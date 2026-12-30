/**
 * src/lib/catalog/sql-repository.ts
 *
 * Canonical SQL Catalog Repository implementation.
 * Consolidates query building, market scoping, in-memory registry filtering,
 * nearest price match heuristics, and ProductOffer normalization over an explicit SqlDriver.
 */

import {
  resolveComponent,
  hasWattageConflict,
  type RegistrySpec,
  type ResolvedSpec,
  type ComponentCategory
} from "@/lib/registry";
import { COMPONENT_CATEGORIES, BUILD_RELEVANT_SQL } from "@/lib/db/catalog-scope";
import type { Product } from "@/types/db";
import { toPriceMinor } from "@/types/catalog";
import { STANDARD_MARKETS, type MarketMetadata } from "@/lib/config/deployment";
import type { SqlDriver } from "./sql-driver";
import { aggregateModels, matchesModelId } from "./model-aggregator";
import { matchesSocket, matchesFormFactor, matchesDdr, matchesModules } from "./spec-filters";
import type {
  CatalogRepository,
  CatalogScope,
  GetCatalogResult,
  SearchProductsInput,
  SearchProductsResult,
  SearchProductItem,
  NearestMatch,
  CategoryBaselineResult,
  CatalogFreshnessResult,
  CatalogCategorySummary,
  ListModelsInput,
  ListModelsResult
} from "./repository";
import type { ProductOffer } from "./types";

export { BUILD_RELEVANT_SQL };

const SORT_COLUMNS = {
  price: "price",
  name: "name",
  retailer: "retailer",
  last_scraped: "last_scraped"
} as const;

type SortField = keyof typeof SORT_COLUMNS;

function isSortField(value: unknown): value is SortField {
  return typeof value === "string" && (Object.keys(SORT_COLUMNS) as string[]).includes(value.trim().toLowerCase());
}

/**
 * Resolves the SQL sort column and direction. A sort field passed as `order`
 * (e.g. order: "price") is treated as `sort_by` when `sort_by` isn't set, and
 * any other unexpected `order` value falls back to the default direction
 * instead of reaching the SQL string.
 */
function normalizeSort(input: SearchProductsInput): { sortColumn: string; order: "asc" | "desc" } {
  const rawSortBy = typeof input.sort_by === "string" ? input.sort_by.trim().toLowerCase() : "";
  const rawOrder = typeof input.order === "string" ? input.order.trim().toLowerCase() : "";
  let sortBy: SortField = "price";
  if (isSortField(rawSortBy)) {
    sortBy = rawSortBy;
  } else if (input.sort_by === undefined && isSortField(rawOrder)) {
    sortBy = rawOrder;
  }
  const order: "asc" | "desc" =
    input.order === "asc" || input.order === "desc"
      ? input.order
      : sortBy === "price" ? "desc" : "asc";
  return { sortColumn: SORT_COLUMNS[sortBy], order };
}

/**
 * `count` items picked evenly by rank from a price-ascending list, always
 * including the cheapest and the priciest, so a short result still shows the
 * whole price range.
 */
export function spreadByRank<T>(sorted: readonly T[], count: number): T[] {
  if (sorted.length <= count) return [...sorted];
  if (count <= 1) return sorted.slice(0, count);
  const picked = new Set<number>();
  for (let i = 0; i < count; i++) picked.add(Math.round((i * (sorted.length - 1)) / (count - 1)));
  return [...picked].sort((a, b) => a - b).map((index) => sorted[index]);
}

export type RegistrySpecResolver = (
  product: Product,
  scope?: CatalogScope
) => ResolvedSpec | undefined;

export function rowToProduct(row: unknown): Product {
  const r = row as Record<string, unknown>;
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    normalized_name: r.normalized_name != null ? String(r.normalized_name) : null,
    registry_key: r.registry_key != null ? String(r.registry_key) : null,
    price: r.price != null ? Number(r.price) : null,
    currency: String(r.currency ?? "USD"),
    country_code: String(r.country_code ?? "US"),
    retailer: String(r.retailer ?? ""),
    url: String(r.url ?? ""),
    image_url: r.image_url != null ? String(r.image_url) : null,
    in_stock: (Number(r.in_stock ?? 0) ? 1 : 0) as 0 | 1,
    category: String(r.category ?? ""),
    subcategory: r.subcategory != null ? String(r.subcategory) : null,
    specs:
      r.specs != null
        ? typeof r.specs === "object"
          ? JSON.stringify(r.specs)
          : String(r.specs)
        : null,
    first_seen: r.first_seen != null ? String(r.first_seen) : "",
    last_scraped: r.last_scraped != null ? String(r.last_scraped) : ""
  };
}

/** Parses persisted offer-level JSON specs safely into a plain object. */
function parseOfferSpecs(raw: Product["specs"]): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return undefined;
}

/**
 * Merges offer-level package, fan-count, and conflict metadata on top of a
 * matched registry spec so listing-specific overrides (e.g. tray CPU
 * `includes_cooler: false` or `included_fans: 0`) are never erased by a
 * generic registry entry.
 */
function mergeOfferSpecs(
  registrySpec: RegistrySpec | undefined,
  offerSpecs: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!registrySpec && !offerSpecs) return null;
  if (!registrySpec) return { ...offerSpecs };
  if (!offerSpecs) return { ...registrySpec };
  const merged: Record<string, unknown> = { ...registrySpec };
  for (const key of ["includes_cooler", "cooler_included", "cooler_name", "included_fans", "spec_conflict"] as const) {
    if (offerSpecs[key] !== undefined) {
      merged[key] = offerSpecs[key];
    }
  }
  if (offerSpecs.efficiency !== undefined && merged.efficiency === undefined) {
    merged.efficiency = offerSpecs.efficiency;
  }
  return merged;
}

export class SqlCatalogRepository implements CatalogRepository {
  constructor(
    protected driver: SqlDriver,
    protected registryResolver?: RegistrySpecResolver
  ) {}

  /**
   * Resolves component specifications using the injected resolver boundary.
   */
  protected resolveProductSpec(product: Product, scope?: CatalogScope): ResolvedSpec | undefined {
    if (this.registryResolver) {
      return this.registryResolver(product, scope);
    }
    // Safe default: static registry match without local getDb() fallback
    return resolveComponent(
      {
        key: product.registry_key ?? undefined,
        name: product.normalized_name ?? product.name,
        category: product.category
      },
      { skipDbLookup: true }
    );
  }

  /**
   * Retrieves category-level catalog summaries, counts, and price ranges
   * filtered by market scope (countryCode and currency).
   */
  async getCatalog(
    scope: CatalogScope = { countryCode: "US", currency: "USD" }
  ): Promise<GetCatalogResult> {
    const effectiveScope =
      typeof scope === "string"
        ? { countryCode: scope, currency: "USD" }
        : scope ?? { countryCode: "US", currency: "USD" };

    const countryCode = effectiveScope.countryCode ?? "US";
    const currency = effectiveScope.currency ?? "USD";
    const args: unknown[] = [countryCode, currency];

    const buildSql = `
      SELECT category, COUNT(*) AS count, COALESCE(SUM(in_stock), 0) AS in_stock_count,
             MIN(price) AS price_min, MAX(price) AS price_max
      FROM products
      WHERE country_code = ? AND currency = ? AND ${BUILD_RELEVANT_SQL}
      GROUP BY category
    `.trim();

    const subSql = `
      SELECT category, subcategory, COUNT(*) AS count, MIN(price) AS price_min, MAX(price) AS price_max
      FROM products
      WHERE country_code = ? AND currency = ? AND subcategory IS NOT NULL
      GROUP BY category, subcategory
    `.trim();

    const [buildRows, subRows] = await Promise.all([
      this.driver.all<{
        category: string;
        count: number;
        in_stock_count: number;
        price_min: number | null;
        price_max: number | null;
      }>(buildSql, args, effectiveScope),
      this.driver.all<{
        category: string;
        subcategory: string;
        count: number;
        price_min: number | null;
        price_max: number | null;
      }>(subSql, args, effectiveScope)
    ]);

    type Range = { count: number; price_min: number | null; price_max: number | null };
    const buildByCategory = new Map<
      string,
      { count: number; in_stock_count: number; price_min: number | null; price_max: number | null }
    >();
    for (const r of buildRows) {
      buildByCategory.set(String(r.category), {
        count: Number(r.count ?? 0),
        in_stock_count: Number(r.in_stock_count ?? 0),
        price_min: r.price_min != null ? Number(r.price_min) : null,
        price_max: r.price_max != null ? Number(r.price_max) : null
      });
    }

    const subsByCategory = new Map<string, Record<string, Range>>();
    for (const row of subRows) {
      const cat = String(row.category);
      const subcat = String(row.subcategory);
      const bucket = subsByCategory.get(cat) ?? {};
      bucket[subcat] = {
        count: Number(row.count ?? 0),
        price_min: row.price_min != null ? Number(row.price_min) : null,
        price_max: row.price_max != null ? Number(row.price_max) : null
      };
      subsByCategory.set(cat, bucket);
    }

    const categories: CatalogCategorySummary[] = COMPONENT_CATEGORIES.map(
      (category: ComponentCategory) => {
        const build = buildByCategory.get(category);
        const subcategories = subsByCategory.get(category);
        const accessories = subcategories
          ? Object.keys(subcategories).filter((key) => key !== "internal")
          : [];

        const note = !build?.count
          ? "No products in the catalog for this category. Do not recommend or invent specific products for it."
          : accessories.length
            ? `count/price_min/price_max above cover build parts only. ${accessories.join(", ")} are stocked accessories, not build parts - offer them only if the user explicitly asks.`
            : undefined;

        const categoryObj: CatalogCategorySummary = {
          category,
          count: build?.count ?? 0,
          in_stock_count: build?.in_stock_count ?? 0,
          price_min: build?.price_min ?? null,
          price_max: build?.price_max ?? null,
          ...(subcategories ? { subcategories } : {})
        };
        if (note !== undefined) {
          categoryObj.note = note;
        }
        return categoryObj;
      }
    );

    return {
      categories,
      scope: { country_code: countryCode, currency }
    };
  }

  /**
   * Searches products within the catalog according to filters, specifications, and scope.
   */
  async searchProducts(
    input: SearchProductsInput = {},
    scope: CatalogScope = { countryCode: "US", currency: "USD" }
  ): Promise<SearchProductsResult> {
    const effectiveScope =
      typeof scope === "string"
        ? { countryCode: scope, currency: "USD" }
        : scope ?? { countryCode: "US", currency: "USD" };

    const countryCode = effectiveScope.countryCode ?? "US";
    const currency = effectiveScope.currency ?? "USD";

    const where: string[] = [];
    const params: unknown[] = [];

    if (effectiveScope.countryCode) {
      where.push("country_code = ?");
      params.push(effectiveScope.countryCode);
    }
    if (effectiveScope.currency) {
      where.push("currency = ?");
      params.push(effectiveScope.currency);
    }

    if (input.product_ids) {
      if (input.product_ids.length === 0) return { results: [], total_matching: 0 };
      where.push(`id IN (${input.product_ids.map(() => "?").join(", ")})`);
      params.push(...input.product_ids);
    }

    const searchTerm = (input.term ?? input.query)?.trim();
    if (searchTerm) {
      where.push("(name LIKE ? OR normalized_name LIKE ?)");
      params.push(`%${searchTerm}%`, `%${searchTerm}%`);
    }

    const normalizedCategory = input.category ? input.category.trim().toLowerCase() : undefined;
    if (normalizedCategory) {
      where.push("category = ?");
      params.push(normalizedCategory);
    }

    if (input.subcategory) {
      where.push("subcategory = ?");
      params.push(input.subcategory);
    } else {
      where.push(BUILD_RELEVANT_SQL);
    }

    const priceMin = input.price_min ?? input.minPrice;
    if (priceMin !== undefined) {
      where.push("price >= ?");
      params.push(priceMin);
    }

    const priceMax = input.price_max ?? input.maxPrice;
    if (priceMax !== undefined) {
      where.push("price <= ?");
      params.push(priceMax);
    }

    if (input.retailer) {
      where.push("retailer LIKE ?");
      params.push(`%${input.retailer}%`);
    }

    const effectiveInStock =
      input.in_stock !== undefined ? input.in_stock : input.inStockOnly !== false;
    if (input.in_stock !== undefined) {
      where.push("in_stock = ?");
      params.push(input.in_stock ? 1 : 0);
    } else if (input.inStockOnly === false) {
      // Caller explicitly allowed out-of-stock items
    } else {
      where.push("in_stock = 1");
    }

    const spread = input.price_spread === true;
    const { sortColumn, order } = spread ? { sortColumn: SORT_COLUMNS.price, order: "asc" as const } : normalizeSort(input);
    const rawLimit = input.limit !== undefined ? input.limit : 12;
    const limit = Math.max(0, Math.min(rawLimit, 50));
    const requestOffset = spread ? 0 : Math.max(0, input.offset ?? 0);

    const whereClause = where.length > 0 ? where.join(" AND ") : "1=1";

    const hasRegistryFilters = Boolean(
      input.model_id ||
      input.min_gpu_clearance_mm !== undefined ||
      input.min_cooler_clearance_mm !== undefined ||
      input.socket ||
      input.ddr ||
      input.modules !== undefined ||
      input.form_factor ||
      input.min_vram_gb !== undefined ||
      input.segment ||
      input.max_tdp_w !== undefined ||
      input.max_length_mm !== undefined ||
      input.min_capacity_gb !== undefined ||
      input.interface ||
      input.min_wattage !== undefined ||
      (input.brands && input.brands.length > 0)
    );

    if (limit === 0) {
      // When registry filters are present, a plain SQL COUNT(*) would ignore
      // them (they are applied in-memory after spec resolution), so run the
      // filtered scan and count its matches instead.
      if (!hasRegistryFilters) {
        const countRow = await this.driver.get<{ total_matches?: number; count?: number }>(
          `SELECT COUNT(*) AS total_matches FROM products WHERE ${whereClause}`,
          params,
          effectiveScope
        );
        const totalMatching = Number(countRow?.total_matches ?? countRow?.count ?? 0);
        return {
          results: [],
          items: [],
          total_matching: totalMatching,
          totalCount: totalMatching,
          returned: 0,
          has_more: totalMatching > 0,
          scope: { country_code: countryCode, currency }
        };
      }

      let filteredCount = 0;
      const batchSize = 250;
      let dbOffset = 0;
      while (true) {
        const rawRows = await this.driver.all(
          `SELECT * FROM products WHERE ${whereClause} ORDER BY ${SORT_COLUMNS.price} ASC LIMIT ? OFFSET ?`,
          [...params, batchSize, dbOffset],
          effectiveScope
        );
        const rows = rawRows.map(rowToProduct);
        if (rows.length === 0) break;
        dbOffset += rows.length;
        for (const product of rows) {
          const registry = this.resolveProductSpec(product, effectiveScope);
          const offerSpecs = parseOfferSpecs(product.specs);
          const resolvedSpec = registry?.spec ?? (offerSpecs as RegistrySpec | undefined);
          if (this.matchesRegistryFilters(product, resolvedSpec, input, registry?.key ?? product.registry_key ?? undefined)) {
            filteredCount++;
          }
        }
        if (rows.length < batchSize) break;
      }
      const totalMatching = filteredCount;
      return {
        results: [],
        items: [],
        total_matching: totalMatching,
        totalCount: totalMatching,
        returned: 0,
        has_more: totalMatching > 0,
        scope: { country_code: countryCode, currency }
      };
    }

    // A spread needs every match, so it reads them in one query instead of
    // one round trip per 250 rows (remote drivers pay per query).
    const batchSize = spread ? 100_000 : 250;
    let dbOffset = 0;
    let skipped = 0;
    let reachedEnd = false;
    const matches: Array<{
      product: Product;
      registry: ResolvedSpec | undefined;
      resolvedSpec: RegistrySpec | undefined;
      offerSpecs: Record<string, unknown> | undefined;
    }> = [];

    while (true) {
      const batchSql = `SELECT * FROM products WHERE ${whereClause} ORDER BY ${sortColumn} ${order.toUpperCase()} LIMIT ? OFFSET ?`;

      const rawRows = await this.driver.all(
        batchSql,
        [...params, batchSize, dbOffset],
        effectiveScope
      );
      const rows = rawRows.map(rowToProduct);
      if (rows.length === 0) {
        reachedEnd = true;
        break;
      }
      dbOffset += rows.length;

      for (const product of rows) {
        const registry = this.resolveProductSpec(product, effectiveScope);
        const offerSpecs = parseOfferSpecs(product.specs);
        const resolvedSpec = registry?.spec ?? (offerSpecs as RegistrySpec | undefined);

        if (this.matchesRegistryFilters(product, resolvedSpec, input, registry?.key ?? product.registry_key ?? undefined)) {
          if (skipped < requestOffset) {
            skipped++;
          } else {
            matches.push({ product, registry, resolvedSpec, offerSpecs });
            if (!spread && !hasRegistryFilters && matches.length >= limit + 1) break;
          }
        }
      }

      if (rows.length < batchSize) {
        reachedEnd = true;
        break;
      }

      if (!spread && matches.length >= limit + 1) {
        break;
      }
    }

    // The ladder spans priced matches only: a listing without a price can't
    // stand for the cheap end of the range.
    const pricedMatches = spread ? matches.filter((m) => typeof m.product.price === "number") : [];
    const spreadRange = pricedMatches.length > 0
      ? { min: pricedMatches[0].product.price as number, max: pricedMatches[pricedMatches.length - 1].product.price as number }
      : undefined;
    const results: SearchProductItem[] = (spread ? spreadByRank(pricedMatches, limit) : matches.slice(0, limit)).map(
      ({ product, registry, offerSpecs }) => {
        const isInStock = product.in_stock === 1 || Boolean(product.in_stock);
        const offer: ProductOffer = {
          id: product.id,
          productId: String(product.id),
          retailerId: product.retailer
            ? product.retailer
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "")
            : undefined,
          retailer: product.retailer,
          countryCode: product.country_code,
          currencyCode: product.currency,
          price: product.price ?? null,
          priceMinor:
            typeof product.price === "number"
              ? toPriceMinor(product.price, product.currency)
              : undefined,
          destinationUrl: product.url,
          sourceType: "scraped",
          observedAt: product.last_scraped || product.first_seen || new Date().toISOString(),
          lastUpdated: product.last_scraped || new Date().toISOString(),
          availability: isInStock ? "in_stock" : "out_of_stock",
          inStock: isInStock,
          imageUrl: product.image_url ?? null
        };

        return {
          id: String(product.id),
          name: product.name,
          category: product.category,
          subcategory: product.subcategory ?? null,
          price: product.price,
          currency: product.currency,
          country_code: product.country_code,
          retailer: product.retailer,
          url: product.url,
          imageUrl: product.image_url ?? undefined,
          in_stock: isInStock,
          inStock: isInStock,
          registry_key: registry?.key ?? product.registry_key ?? null,
          specs: mergeOfferSpecs(registry?.spec, offerSpecs),
          offers: [offer],
          first_seen: product.first_seen,
          last_scraped: product.last_scraped
        };
      }
    );

    const baseline = normalizedCategory
      ? await this.getCategoryBaseline(normalizedCategory, effectiveScope, input.subcategory)
      : null;
    const sliceName = input.subcategory
      ? `${input.subcategory} ${normalizedCategory ?? input.category}`
      : `build-relevant ${normalizedCategory ?? input.category}`;

    const clause = input.subcategory ? "subcategory = ?" : BUILD_RELEVANT_SQL;

    let nearestAbove: NearestMatch | undefined;
    let nearestBelow: NearestMatch | undefined;

    if (baseline && baseline.in_stock_total > 0 && normalizedCategory) {
      if (priceMax !== undefined) {
        const aboveWhere = ["category = ?", "in_stock = 1", clause, "price > ?"];
        const aboveParams: unknown[] = [normalizedCategory];
        if (effectiveScope.countryCode) {
          aboveWhere.unshift("country_code = ?");
          aboveParams.unshift(effectiveScope.countryCode);
        }
        if (effectiveScope.currency) {
          aboveWhere.splice(effectiveScope.countryCode ? 1 : 0, 0, "currency = ?");
          aboveParams.splice(effectiveScope.countryCode ? 1 : 0, 0, effectiveScope.currency);
        }
        if (input.subcategory) {
          aboveParams.push(input.subcategory);
        }
        aboveParams.push(priceMax);

        const aboveSql = `SELECT * FROM products WHERE ${aboveWhere.join(" AND ")} ORDER BY price ASC LIMIT 100`;
        const aboveRows = (await this.driver.all(aboveSql, aboveParams, effectiveScope)).map(rowToProduct);

        for (const aboveRow of aboveRows) {
          const reg = this.resolveProductSpec(aboveRow, effectiveScope);
          let resSpec = reg?.spec;
          if (!resSpec && aboveRow.specs) {
            if (typeof aboveRow.specs === "object") {
              resSpec = aboveRow.specs as RegistrySpec;
            } else if (typeof aboveRow.specs === "string") {
              try {
                resSpec = JSON.parse(aboveRow.specs);
              } catch {}
            }
          }
          if (this.matchesRegistryFilters(aboveRow, resSpec, input, reg?.key ?? aboveRow.registry_key ?? undefined)) {
            nearestAbove = {
              name: aboveRow.name,
              price: aboveRow.price,
              retailer: aboveRow.retailer,
              registry_key: reg?.key ?? aboveRow.registry_key
            };
            break;
          }
        }
      }

      if (priceMin !== undefined) {
        const belowWhere = ["category = ?", "in_stock = 1", clause, "price < ?"];
        const belowParams: unknown[] = [normalizedCategory];
        if (effectiveScope.countryCode) {
          belowWhere.unshift("country_code = ?");
          belowParams.unshift(effectiveScope.countryCode);
        }
        if (effectiveScope.currency) {
          belowWhere.splice(effectiveScope.countryCode ? 1 : 0, 0, "currency = ?");
          belowParams.splice(effectiveScope.countryCode ? 1 : 0, 0, effectiveScope.currency);
        }
        if (input.subcategory) {
          belowParams.push(input.subcategory);
        }
        belowParams.push(priceMin);

        const belowSql = `SELECT * FROM products WHERE ${belowWhere.join(" AND ")} ORDER BY price DESC LIMIT 100`;
        const belowRows = (await this.driver.all(belowSql, belowParams, effectiveScope)).map(rowToProduct);

        for (const belowRow of belowRows) {
          const reg = this.resolveProductSpec(belowRow, effectiveScope);
          let resSpec = reg?.spec;
          if (!resSpec && belowRow.specs) {
            if (typeof belowRow.specs === "object") {
              resSpec = belowRow.specs as RegistrySpec;
            } else if (typeof belowRow.specs === "string") {
              try {
                resSpec = JSON.parse(belowRow.specs);
              } catch {}
            }
          }
          if (this.matchesRegistryFilters(belowRow, resSpec, input, reg?.key ?? belowRow.registry_key ?? undefined)) {
            nearestBelow = {
              name: belowRow.name,
              price: belowRow.price,
              retailer: belowRow.retailer,
              registry_key: reg?.key ?? belowRow.registry_key
            };
            break;
          }
        }
      }
    }

    if (!results.length) {
      if (baseline && baseline.total === 0) {
        return {
          results: [],
          items: [],
          total_matching: 0,
          totalCount: 0,
          category_total: 0,
          scope: { country_code: countryCode, currency },
          hint: `No ${sliceName} products exist in the catalog for ${countryCode}/${currency}. Do not retry with different prices or filters. Tell the user this component category is currently unavailable and do not invent products.`
        };
      }
      if (baseline && effectiveInStock && baseline.in_stock_total === 0) {
        return {
          results: [],
          items: [],
          total_matching: 0,
          totalCount: 0,
          category_total: baseline.total,
          in_stock_total: 0,
          scope: { country_code: countryCode, currency },
          hint: `All ${baseline.total} ${sliceName} products in the catalog for ${countryCode}/${currency} are currently out of stock. Tell the user that no in-stock options exist right now.`
        };
      }
      if (priceMin !== undefined && priceMax !== undefined && priceMin > priceMax) {
        return {
          results: [],
          items: [],
          total_matching: 0,
          totalCount: 0,
          scope: { country_code: countryCode, currency },
          hint: `price_min (${priceMin}) cannot be greater than price_max (${priceMax}).`
        };
      }

      if (baseline) {
        let hint = searchTerm
          ? `No products match '${searchTerm}'. Say so plainly and use list_models to discover what exists. ${baseline.in_stock_total} of ${baseline.total} ${sliceName} products are in stock; in-stock prices range ${baseline.min_price}-${baseline.max_price} in standard major units (e.g. Rupees/Dollars).`
          : `${baseline.in_stock_total} of ${baseline.total} ${sliceName} products are in stock but none match these filters. In-stock prices range ${baseline.min_price}-${baseline.max_price} in standard major units (e.g. Rupees/Dollars).`;

        if (nearestBelow && nearestAbove) {
          hint += ` Nearest cheaper option is ${nearestBelow.name} at ${nearestBelow.price}; nearest higher option is ${nearestAbove.name} at ${nearestAbove.price}.`;
        } else if (nearestAbove && priceMax !== undefined) {
          hint += ` Closest in-stock option above your price_max (${priceMax}) is ${nearestAbove.name} at ${nearestAbove.price}. Increase price_max to at least ${nearestAbove.price}.`;
        } else if (nearestBelow && priceMin !== undefined) {
          hint += ` Closest in-stock option below your price_min (${priceMin}) is ${nearestBelow.name} at ${nearestBelow.price}. Lower price_min to at least ${nearestBelow.price}.`;
        } else {
          hint += " Adjust price bounds into that range or relax brand/spec filters.";
        }

        return {
          results: [],
          items: [],
          total_matching: 0,
          totalCount: 0,
          category_total: baseline.total,
          in_stock_total: baseline.in_stock_total,
          category_price_range: { min: baseline.min_price, max: baseline.max_price },
          scope: { country_code: countryCode, currency },
          ...(nearestAbove ? { nearest_above: nearestAbove } : {}),
          ...(nearestBelow ? { nearest_below: nearestBelow } : {}),
          hint
        };
      }

      return {
        results: [],
        items: [],
        total_matching: 0,
        totalCount: 0,
        ...(nearestAbove ? { nearest_above: nearestAbove } : {}),
        ...(nearestBelow ? { nearest_below: nearestBelow } : {}),
        scope: { country_code: countryCode, currency },
        hint: searchTerm
          ? `No products match '${searchTerm}'. Say so plainly and use list_models to discover what exists before retrying search_products.`
          : `No matching ${sliceName} products found with the given filters. Try relaxing brand, retailer, or specification constraints, or use list_models to discover what exists.`
      };
    }

    const prices = results.map((r) => r.price).filter((p): p is number => typeof p === "number");
    const batchPriceRange = prices.length
      ? { min: Math.min(...prices), max: Math.max(...prices) }
      : { min: null, max: null };

    const countRow = await this.driver.get<{ total_matches?: number; count?: number }>(
      `SELECT COUNT(*) AS total_matches FROM products WHERE ${whereClause}`,
      params,
      effectiveScope
    );
    const sqlCandidateCount = Number(countRow?.total_matches ?? countRow?.count ?? results.length);

    let totalMatching: number | undefined;
    let hasMore: boolean;

    if (spread) {
      // A spread read every match; it counts the priced ones it can show.
      totalMatching = pricedMatches.length;
      hasMore = pricedMatches.length > results.length;
    } else if (hasRegistryFilters) {
      if (reachedEnd) {
        totalMatching = matches.length + requestOffset;
        hasMore = matches.length > limit;
      } else {
        totalMatching = undefined;
        hasMore = matches.length > limit;
      }
    } else {
      totalMatching = sqlCandidateCount;
      hasMore = totalMatching > requestOffset + results.length;
    }

    let hint: string | undefined;
    const moreMatches = totalMatching === undefined || totalMatching > results.length;
    if (moreMatches || (baseline && baseline.total > results.length)) {
      const products = `matching ${effectiveInStock ? "in-stock " : ""}products`;
      // Which matches these are, so the model knows what it isn't seeing.
      const selection = !moreMatches
        ? ""
        : spread && spreadRange
          ? `, picked evenly across their whole price range (${spreadRange.min}-${spreadRange.max}), cheapest first`
          : sortColumn === SORT_COLUMNS.price
            ? `, the ${order === "asc" ? "cheapest" : "priciest"} first`
            : "";
      const counted = totalMatching === undefined
        ? `Showing ${results.length} ${products}${selection}; more matches are available`
        : `Showing ${results.length} of ${totalMatching} ${products}${selection}`;
      hint = baseline ? `${counted} (${baseline.total} total in category).` : `${counted}.`;
      if (nearestAbove) {
        hint += ` Closest in-stock option above your price_max (${priceMax}) is ${nearestAbove.name} at ${nearestAbove.price}.`;
      }
      if (nearestBelow) {
        hint += ` Closest in-stock option below your price_min (${priceMin}) is ${nearestBelow.name} at ${nearestBelow.price}.`;
      }
    }

    return {
      results,
      items: results,
      total_matching: totalMatching,
      totalCount: totalMatching,
      returned: results.length,
      sql_candidates: hasRegistryFilters && !reachedEnd ? sqlCandidateCount : undefined,
      has_more: hasMore,
      batch_price_range: batchPriceRange,
      category_price_range: baseline ? { min: baseline.min_price, max: baseline.max_price } : undefined,
      category_total: baseline?.total,
      in_stock_total: baseline?.in_stock_total,
      ...(nearestAbove ? { nearest_above: nearestAbove } : {}),
      ...(nearestBelow ? { nearest_below: nearestBelow } : {}),
      ...(hint ? { hint } : {}),
      scope: { country_code: countryCode, currency }
    };
  }

  /**
   * Computes coverage baseline statistics for a category (total products, in-stock count, price range).
   */
  async getCategoryBaseline(
    category: string,
    scope: CatalogScope = { countryCode: "US", currency: "USD" },
    subcategory?: string
  ): Promise<CategoryBaselineResult> {
    const effectiveScope =
      typeof scope === "string"
        ? { countryCode: scope, currency: "USD" }
        : scope ?? { countryCode: "US", currency: "USD" };

    const countryCode = effectiveScope.countryCode;
    const currency = effectiveScope.currency;
    const normalizedCategory = category.trim().toLowerCase();
    const where = ["category = ?"];
    const params: unknown[] = [normalizedCategory];

    if (countryCode) {
      where.unshift("country_code = ?");
      params.unshift(countryCode);
    }
    if (currency) {
      where.splice(countryCode ? 1 : 0, 0, "currency = ?");
      params.splice(countryCode ? 1 : 0, 0, currency);
    }

    const clause = subcategory ? "subcategory = ?" : BUILD_RELEVANT_SQL;
    where.push(clause);
    if (subcategory) {
      params.push(subcategory);
    }

    const sql = `
      SELECT COUNT(*) AS total,
             COALESCE(SUM(in_stock), 0) AS in_stock_total,
             MIN(CASE WHEN in_stock = 1 THEN price END) AS min_price,
             MAX(CASE WHEN in_stock = 1 THEN price END) AS max_price
      FROM products
      WHERE ${where.join(" AND ")}
    `.trim();

    const row = await this.driver.get<{
      total?: number;
      in_stock_total?: number;
      min_price?: number | null;
      max_price?: number | null;
    }>(sql, params, effectiveScope);

    const total = Number(row?.total ?? 0);
    const in_stock_total = Number(row?.in_stock_total ?? 0);
    const min_price = row?.min_price != null ? Number(row?.min_price) : null;
    const max_price = row?.max_price != null ? Number(row?.max_price) : null;

    return {
      total,
      in_stock_total,
      min_price,
      max_price,
      totalCount: total,
      inStockTotal: in_stock_total,
      minPrice: min_price,
      maxPrice: max_price
    };
  }

  /**
   * Returns catalog freshness metadata (last scraped timestamp, product count).
   */
  async getFreshness(countryCode?: string): Promise<CatalogFreshnessResult> {
    let sql = "SELECT COUNT(*) as productCount, MAX(last_scraped) as lastScraped FROM products";
    const params: unknown[] = [];
    if (countryCode) {
      sql += " WHERE country_code = ?";
      params.push(countryCode.toUpperCase());
    }

    const row = await this.driver.get<{ productCount?: number; lastScraped?: string | null }>(
      sql,
      params
    );

    let rowCounts: Array<{ countryCode: string; count: number; lastScraped?: string | null }> | undefined = undefined;
    if (!countryCode) {
      try {
        const counts = await this.driver.all<{
          countryCode?: string;
          country_code?: string;
          count?: number;
          lastScraped?: string | null;
          last_scraped?: string | null;
        }>(`
          SELECT country_code AS countryCode, COUNT(*) AS count, MAX(last_scraped) AS lastScraped
          FROM products
          GROUP BY country_code
          ORDER BY country_code
        `);
        rowCounts = counts.map((c) => ({
          countryCode: String(c.countryCode ?? c.country_code ?? ""),
          count: Number(c.count ?? 0),
          lastScraped: c.lastScraped ?? c.last_scraped ?? null
        }));
      } catch {
        rowCounts = [];
      }
    }

    return {
      lastScraped: row?.lastScraped ?? null,
      productCount: Number(row?.productCount ?? 0),
      ...(countryCode ? { countryCode: countryCode.toUpperCase() } : {}),
      ...(rowCounts ? { rowCounts } : {})
    };
  }

  /**
   * Returns supported markets metadata for markets that actually have in-stock products.
   * Derives available country codes from the catalog; STANDARD_MARKETS supplies names,
   * currencies and locales.
   */
  async getMarkets(): Promise<MarketMetadata[]> {
    if (!this.driver.isOpen()) {
      throw new Error("Repository is closed");
    }

    let rows: Array<{
      country_code?: string;
      countryCode?: string;
      currency?: string;
    }> = [];

    try {
      rows = await this.driver.all<{
        country_code?: string;
        countryCode?: string;
        currency?: string;
      }>(`
        SELECT DISTINCT country_code, currency
        FROM products
        WHERE in_stock = 1
        ORDER BY country_code ASC
      `);
    } catch {
      return [];
    }

    const standardByCode = new Map<string, MarketMetadata>(
      STANDARD_MARKETS.map((m) => [m.code.toUpperCase(), m])
    );

    const marketsMap = new Map<string, MarketMetadata>();

    for (const row of rows) {
      const rawCode = row.country_code ?? row.countryCode;
      if (!rawCode) continue;
      const code = String(rawCode).trim().toUpperCase();
      const currency = row.currency ? String(row.currency).trim().toUpperCase() : undefined;

      const standard = standardByCode.get(code);
      if (!marketsMap.has(code)) {
        if (standard) {
          const supportedCurrencies = [...standard.supportedCurrencies];
          if (currency && !supportedCurrencies.includes(currency)) {
            supportedCurrencies.push(currency);
          }
          marketsMap.set(code, {
            ...standard,
            supportedCurrencies
          });
        } else {
          let name = code;
          try {
            const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
            name = displayNames.of(code) ?? code;
          } catch {
            name = code;
          }
          const defaultCurrency = currency ?? "USD";
          marketsMap.set(code, {
            code,
            name,
            defaultCurrency,
            supportedCurrencies: [defaultCurrency],
            locale: `en-${code}`
          });
        }
      } else if (currency) {
        const existing = marketsMap.get(code)!;
        if (!existing.supportedCurrencies.includes(currency)) {
          existing.supportedCurrencies.push(currency);
        }
      }
    }

    return Array.from(marketsMap.values());
  }

  /**
   * Closes underlying database or client connections upon teardown.
   */
  async close(): Promise<void> {
    await this.driver.close();
  }

  /**
   * Lists aggregated component models and their specs, price ranges, and listing counts.
   */
  async listModels(
    input: ListModelsInput = {},
    scope: CatalogScope = { countryCode: "US", currency: "USD" }
  ): Promise<ListModelsResult> {
    const effectiveScope =
      typeof scope === "string"
        ? { countryCode: scope, currency: "USD" }
        : scope ?? { countryCode: "US", currency: "USD" };

    const countryCode = effectiveScope.countryCode ?? "US";
    const currency = effectiveScope.currency ?? "USD";

    if (input.price_min !== undefined && input.price_max !== undefined && input.price_min > input.price_max) {
      return {
        models: [],
        total_matching_models: 0,
        returned_models: 0,
        truncated: false,
        scope: { country_code: countryCode, currency },
        hint: `price_min (${input.price_min}) cannot be greater than price_max (${input.price_max}).`
      };
    }

    const where: string[] = [];
    const params: unknown[] = [];

    if (effectiveScope.countryCode) {
      where.push("country_code = ?");
      params.push(effectiveScope.countryCode);
    }
    if (effectiveScope.currency) {
      where.push("currency = ?");
      params.push(effectiveScope.currency);
    }

    const normalizedCategory = input.category ? input.category.trim().toLowerCase() : undefined;
    if (normalizedCategory) {
      where.push("category = ?");
      params.push(normalizedCategory);
    }

    where.push(BUILD_RELEVANT_SQL);

    if (input.price_min !== undefined) {
      where.push("price >= ?");
      params.push(input.price_min);
    }

    if (input.price_max !== undefined) {
      where.push("price <= ?");
      params.push(input.price_max);
    }

    const effectiveInStock = input.in_stock !== false;
    if (effectiveInStock) {
      where.push("in_stock = 1");
    } else if (input.in_stock === false) {
      where.push("in_stock = 0");
    }

    const whereClause = where.length > 0 ? where.join(" AND ") : "1=1";
    const sql = `SELECT * FROM products WHERE ${whereClause} ORDER BY price ASC`;
    const rawRows = await this.driver.all(sql, params, effectiveScope);
    const products = rawRows.map(rowToProduct);

    const allModels = aggregateModels(products, {
      resolveSpec: (product) => {
        const reg = this.resolveProductSpec(product, effectiveScope);
        return { spec: reg?.spec, key: reg?.key };
      },
      input
    });

    const requestedLimit = input.limit !== undefined ? Number(input.limit) : 20;
    const limit = Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : 20);

    const totalMatching = allModels.length;
    const returnedList = allModels.slice(0, limit);
    const truncated = totalMatching > returnedList.length;

    let hint: string | undefined;
    if (truncated) {
      hint = `Showing ${returnedList.length} of ${totalMatching} matching models. Narrow results by category, price bounds, or specification filters.`;
    } else if (returnedList.length === 0) {
      hint = "No models found matching the specified criteria.";
    }

    return {
      models: returnedList,
      total_matching_models: totalMatching,
      returned_models: returnedList.length,
      truncated,
      scope: {
        country_code: countryCode,
        currency
      },
      ...(hint ? { hint } : {})
    };
  }

  protected matchesRegistryFilters(
    product: Product,
    spec: RegistrySpec | undefined,
    input: SearchProductsInput,
    registryKey?: string
  ): boolean {
    if (input.model_id) {
      if (!matchesModelId(product, spec, input.model_id, registryKey)) {
        return false;
      }
    }
    if (input.brands?.length) {
      const haystack = `${spec?.brand ?? ""} ${product.name}`.toLowerCase();
      if (!input.brands.some((brand) => haystack.includes(brand.toLowerCase()))) return false;
    }
    if (input.socket && !matchesSocket(spec, input.socket)) return false;
    if (input.ddr && !matchesDdr(spec, input.ddr)) return false;
    if (input.modules !== undefined && !matchesModules(spec, input.modules, product.name, registryKey)) return false;
    if (input.form_factor && !matchesFormFactor(spec, input.form_factor)) return false;
    if (input.min_vram_gb !== undefined && Number(spec?.vram_gb ?? -1) < input.min_vram_gb)
      return false;
    if (input.segment && spec?.segment !== input.segment) return false;
    if (
      input.max_tdp_w !== undefined &&
      Number(spec?.tdp_w ?? Number.POSITIVE_INFINITY) > input.max_tdp_w
    )
      return false;
    if (
      input.max_length_mm !== undefined &&
      Number(spec?.length_mm ?? Number.POSITIVE_INFINITY) > input.max_length_mm
    )
      return false;
    if (input.min_gpu_clearance_mm !== undefined) {
      const caseGpuMax = spec?.max_gpu_length_mm;
      if (caseGpuMax === undefined || caseGpuMax === null || Number(caseGpuMax) < input.min_gpu_clearance_mm) {
        return false;
      }
    }
    if (input.min_cooler_clearance_mm !== undefined) {
      const caseCoolerMax = spec?.max_cooler_height_mm;
      if (caseCoolerMax === undefined || caseCoolerMax === null || Number(caseCoolerMax) < input.min_cooler_clearance_mm) {
        return false;
      }
    }
    if (
      input.min_capacity_gb !== undefined &&
      Number(spec?.capacity_gb ?? -1) < input.min_capacity_gb
    )
      return false;
    if (input.interface && spec?.interface !== input.interface) return false;
    const psuWattage = spec?.wattage ?? spec?.wattage_w;
    if (input.min_wattage !== undefined && spec && hasWattageConflict(spec))
      return false;
    if (input.min_wattage !== undefined && Number(psuWattage ?? -1) < input.min_wattage)
      return false;
    return true;
  }
}
