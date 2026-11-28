import crypto from "crypto";
import { eq, desc, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  ordersTable,
  productsTable,
  productVariantsTable,
  collectionProductsTable,
  paymentTransactionsTable,
  pollingAuditLogsTable,
} from "../../db/schema/index.js";
import { z } from "zod";
import { updateOrderStatusSchema, upsertProductSchema, verifyPaymentSchema } from "./admin.schema.js";
import { productsService } from "../products/products.service.js";
import { collectionsService } from "../collections/collections.service.js";
import { logger } from "../../lib/logger.js";
import { cache } from "../../lib/redis.js";
import { borzoService } from "../../lib/borzo.js";
import { cmsService } from "../cms/cms.service.js";
import { AppError } from "../../middlewares/error-handler.js";
import { DEFAULT_SHIPPING_SETTINGS, STORE_UPI, buildUpiUri } from "../../config/store-payment.js";
import { triggerStorefrontRevalidation } from "../../lib/revalidate.js";

export class AdminService {
  private async invalidateOrderCaches(): Promise<void> {
    await Promise.all([
      cache.delByPrefixes(["admin:orders:list:"]),
      cache.del("admin:payments:overview"),
    ]);
  }

  async listOrders(params?: { status?: string; limit?: number; offset?: number }) {
    const limit = params?.limit || 50;
    const offset = params?.offset || 0;
    const cacheKey = `admin:orders:list:${params?.status || "all"}:${limit}:${offset}`;

    const cached = await cache.get<Array<typeof ordersTable.$inferSelect>>(cacheKey);
    if (cached) return cached;

    let query = db.select().from(ordersTable).orderBy(desc(ordersTable.createdAt)).limit(limit).offset(offset);

    if (params?.status) {
      query = db
        .select()
        .from(ordersTable)
        .where(eq(ordersTable.status, params.status))
        .orderBy(desc(ordersTable.createdAt))
        .limit(limit)
        .offset(offset) as any;
    }

    const rows = await query;
    await cache.set(cacheKey, rows, 30); // 30s Redis cache to offload 4s admin polling
    return rows;
  }

  async updateOrderDropshipDetails(orderId: string, input: z.infer<typeof updateOrderStatusSchema>) {
    const [existing] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);

    if (!existing) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    const [updated] = await db
      .update(ordersTable)
      .set({
        status: input.status || existing.status,
        paymentStatus: input.paymentStatus || existing.paymentStatus,
        paymentMethod: input.paymentMethod || existing.paymentMethod,
        supplierOrderId: input.supplierOrderId !== undefined ? input.supplierOrderId : existing.supplierOrderId,
        supplierOrderUrl: input.supplierOrderUrl !== undefined ? input.supplierOrderUrl : existing.supplierOrderUrl,
        supplierCost: input.supplierCost !== undefined ? input.supplierCost.toFixed(2) : existing.supplierCost,
        supplierNotes: input.supplierNotes !== undefined ? input.supplierNotes : existing.supplierNotes,
        courierTrackingNumber: input.courierTrackingNumber !== undefined ? input.courierTrackingNumber : existing.courierTrackingNumber,
        courierTrackingUrl: input.courierTrackingUrl !== undefined ? input.courierTrackingUrl : existing.courierTrackingUrl,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId))
      .returning();

    logger.info(`Admin updated order #${updated.orderNumber} status to [${updated.status}], payment [${updated.paymentStatus}]`);
    await this.invalidateOrderCaches();
    return updated;
  }

  async verifyOrderPayment(orderId: string, input: z.infer<typeof verifyPaymentSchema>) {
    const [existing] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);

    if (!existing) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    const newPaymentStatus = input.paymentStatus;
    // Auto-confirm order if marking as paid and status was pending
    let newStatus = existing.status;
    if (newPaymentStatus === "paid" && input.autoConfirmOrder && existing.status === "pending") {
      newStatus = "confirmed";
    }

    const verificationNote = input.utr
      ? `[UPI Verified - UTR: ${input.utr.trim()}] ${input.notes || ""}`.trim()
      : input.notes
        ? `[Payment Verified] ${input.notes.trim()}`
        : existing.notes;

    const [updated] = await db
      .update(ordersTable)
      .set({
        paymentStatus: newPaymentStatus,
        status: newStatus,
        notes: verificationNote,
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId))
      .returning();

    logger.info(`Admin verified payment for order #${updated.orderNumber}: paymentStatus=[${newPaymentStatus}], status=[${newStatus}]`);
    await this.invalidateOrderCaches();

    // Auto-book Borzo delivery if enabled in Shipping & Borzo settings
    if (newPaymentStatus === "paid" && !updated.courierTrackingNumber) {
      const shipping = await cmsService.getSectionData("shipping").catch(() => null);
      if (shipping?.borzoEnabled && shipping?.borzoAutoBookOnVerify && borzoService.isConfigured()) {
        try {
          const booked = await this.bookBorzoForOrder(orderId);
          return booked.order;
        } catch (err) {
          logger.warn(`Auto Borzo booking skipped/failed for order #${updated.orderNumber}`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return updated;
  }

  private async getBorzoOrderContext(orderId: string) {
    const [order] = await db.select().from(ordersTable).where(eq(ordersTable.id, orderId)).limit(1);
    if (!order) {
      throw new AppError("Order not found", 404, "ORDER_NOT_FOUND");
    }

    const shipping = await cmsService.getSectionData("shipping").catch(() => null);
    const pickupAddress = String(shipping?.borzoPickupAddress || "").trim();
    if (!pickupAddress) {
      throw new AppError(
        "Set your store pickup address in CMS → Delivery & Borzo Settings first.",
        400,
        "PICKUP_ADDRESS_REQUIRED",
      );
    }

    const pickupName = String(shipping?.borzoPickupName || DEFAULT_SHIPPING_SETTINGS.borzoPickupName);
    const pickupPhone = String(shipping?.borzoPickupPhone || DEFAULT_SHIPPING_SETTINGS.borzoPickupPhone);
    const vehicleTypeId = Number(shipping?.borzoVehicleTypeId || DEFAULT_SHIPPING_SETTINGS.borzoVehicleTypeId);

    const dropoffAddress = [
      order.addressLine1,
      order.addressLine2,
      order.city,
      order.state,
      order.postalCode,
      order.country,
    ]
      .filter(Boolean)
      .join(", ");

    return {
      order,
      pickupAddress,
      pickupName,
      pickupPhone,
      vehicleTypeId,
      dropoffAddress,
      dropoffName: `${order.customerFirstName} ${order.customerLastName}`.trim(),
      dropoffPhone: order.customerPhone,
      matter: `Jewelry - Order #${order.orderNumber}`,
    };
  }

  async calculateBorzoForOrder(orderId: string) {
    const ctx = await this.getBorzoOrderContext(orderId);
    return borzoService.calculateOrder({
      matter: ctx.matter,
      pickupAddress: ctx.pickupAddress,
      pickupPhone: ctx.pickupPhone,
      pickupName: ctx.pickupName,
      dropoffAddress: ctx.dropoffAddress,
      dropoffPhone: ctx.dropoffPhone,
      dropoffName: ctx.dropoffName,
      clientOrderId: ctx.order.orderNumber,
      vehicleTypeId: ctx.vehicleTypeId,
    });
  }

  async bookBorzoForOrder(orderId: string) {
    const ctx = await this.getBorzoOrderContext(orderId);
    const borzo = await borzoService.createOrder({
      matter: ctx.matter,
      pickupAddress: ctx.pickupAddress,
      pickupPhone: ctx.pickupPhone,
      pickupName: ctx.pickupName,
      dropoffAddress: ctx.dropoffAddress,
      dropoffPhone: ctx.dropoffPhone,
      dropoffName: ctx.dropoffName,
      clientOrderId: ctx.order.orderNumber,
      vehicleTypeId: ctx.vehicleTypeId,
    });

    const borzoNote = `[Borzo #${borzo.borzoOrderName} • ₹${borzo.deliveryFeeAmount}]`;
    const mergedNotes = ctx.order.notes
      ? `${ctx.order.notes} ${borzoNote}`
      : borzoNote;

    const [updated] = await db
      .update(ordersTable)
      .set({
        status: ctx.order.status === "pending" ? "confirmed" : ctx.order.status,
        courierTrackingNumber: borzo.borzoOrderId ? String(borzo.borzoOrderId) : ctx.order.courierTrackingNumber,
        courierTrackingUrl: borzo.trackingUrl || ctx.order.courierTrackingUrl,
        notes: mergedNotes,
        updatedAt: new Date(),
      })
      .where(eq(ordersTable.id, orderId))
      .returning();

    await this.invalidateOrderCaches();
    return { borzo, order: updated };
  }

  async getPaymentReceivingOverview() {
    const cacheKey = "admin:payments:overview";
    const cached = await cache.get<any>(cacheKey);
    if (cached) return cached;

    const [aggregatedOrders, recentTransactions, recentAuditLogs] = await Promise.all([
      db
        .select({
          paymentMethod: ordersTable.paymentMethod,
          paymentStatus: ordersTable.paymentStatus,
          count: sql<number>`count(*)::int`,
          totalAmount: sql<string>`coalesce(sum(${ordersTable.total}), 0)`,
        })
        .from(ordersTable)
        .groupBy(ordersTable.paymentMethod, ordersTable.paymentStatus),
      db
        .select()
        .from(paymentTransactionsTable)
        .orderBy(desc(paymentTransactionsTable.createdAt))
        .limit(20),
      db
        .select()
        .from(pollingAuditLogsTable)
        .orderBy(desc(pollingAuditLogsTable.createdAt))
        .limit(10),
    ]);

    let totalPaidInr = 0;
    let pendingVerificationInr = 0;
    let pendingVerificationCount = 0;
    const paymentMethodCounts = { upi: 0, cod: 0, online: 0 };
    const paymentStatusCounts = { pending: 0, paid: 0, failed: 0, refunded: 0 };

    for (const row of aggregatedOrders) {
      const rowCount = Number(row.count) || 0;
      const rowTotal = Number(row.totalAmount) || 0;
      const method = (row.paymentMethod || "upi").toLowerCase() as keyof typeof paymentMethodCounts;
      const pStatus = (row.paymentStatus || "pending").toLowerCase() as keyof typeof paymentStatusCounts;

      if (paymentMethodCounts[method] !== undefined) {
        paymentMethodCounts[method] += rowCount;
      }
      if (paymentStatusCounts[pStatus] !== undefined) {
        paymentStatusCounts[pStatus] += rowCount;
      }

      if (pStatus === "paid") {
        totalPaidInr += rowTotal;
      } else if (pStatus === "pending") {
        pendingVerificationInr += rowTotal;
        pendingVerificationCount += rowCount;
      }
    }

    const overview = {
      storeUpi: {
        payeeName: STORE_UPI.payeeName,
        vpa: STORE_UPI.vpa,
        phone: STORE_UPI.phone,
        sampleUri: buildUpiUri(1299, "Dainty Dazzle Preview"),
      },
      stats: {
        totalPaidInr: Math.round(totalPaidInr * 100) / 100,
        pendingVerificationInr: Math.round(pendingVerificationInr * 100) / 100,
        pendingVerificationCount,
        paymentMethodCounts,
        paymentStatusCounts,
        totalTransactionsRecorded: recentTransactions.length,
      },
      recentTransactions,
      recentAuditLogs,
    };

    await cache.set(cacheKey, overview, 30);
    return overview;
  }

  async upsertProduct(input: z.infer<typeof upsertProductSchema>) {
    const productId = input.id || `prod_${crypto.randomUUID()}`;

    // Handle category/collection linking
    let targetCollectionId: string | null = null;
    let categoryTag: string | null = null;

    if (input.category && input.category.trim()) {
      const catTitle = input.category.trim();
      targetCollectionId = await collectionsService.ensureCollection(catTitle);
      categoryTag = catTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    }

    const finalTags = Array.from(
      new Set([...(input.tags || []), ...(categoryTag ? [categoryTag] : [])]),
    );

    const productValues = {
      id: productId,
      handle: input.handle.toLowerCase(),
      title: input.title,
      descriptionHtml: input.descriptionHtml,
      availableForSale: input.availableForSale,
      totalInventory: input.totalInventory,
      minPrice: input.minPrice.toFixed(2),
      compareAtPrice: input.compareAtPrice ? input.compareAtPrice.toFixed(2) : null,
      currency: "INR",
      tags: finalTags,
      images: input.images as any,
      isActive: true,
      updatedAt: new Date(),
    };

    await db
      .insert(productsTable)
      .values(productValues)
      .onConflictDoUpdate({
        target: productsTable.id,
        set: productValues,
      });

    // Clear existing variants if updating
    await db.delete(productVariantsTable).where(eq(productVariantsTable.productId, productId));

    if (input.variants.length > 0) {
      await db.insert(productVariantsTable).values(
        input.variants.map((v) => ({
          id: v.id || `var_${crypto.randomUUID()}`,
          productId,
          title: v.title,
          availableForSale: v.availableForSale,
          quantityAvailable: v.quantityAvailable,
          price: v.price.toFixed(2),
          compareAtPrice: v.compareAtPrice ? v.compareAtPrice.toFixed(2) : null,
          currency: "INR",
        })),
      );
    }

    const collectionIdsToLink = new Set<string>(input.collectionIds || []);
    if (targetCollectionId) {
      collectionIdsToLink.add(targetCollectionId);
    }

    if (collectionIdsToLink.size > 0) {
      await db.delete(collectionProductsTable).where(eq(collectionProductsTable.productId, productId));
      await db
        .insert(collectionProductsTable)
        .values([...collectionIdsToLink].map((colId) => ({ collectionId: colId, productId, sortOrder: 0 })))
        .onConflictDoNothing();
    }

    // Invalidate Redis product cache
    await productsService.invalidateCache(input.handle);

    // Trigger instant storefront revalidation webhook
    triggerStorefrontRevalidation(
      [
        "/",
        "/products",
        "/collections/earrings",
        "/collections/necklaces",
        "/collections/new-arrivals",
        `/products/${input.handle}`,
      ],
      ["products", "collections"],
    ).catch((err) => logger.warn("[REVALIDATE] async failure", err));

    return productsService.getProductByHandle(input.handle);
  }

  async deleteProduct(productId: string) {
    const [existing] = await db.select().from(productsTable).where(eq(productsTable.id, productId)).limit(1);

    if (!existing) {
      throw new AppError("Product not found", 404, "PRODUCT_NOT_FOUND");
    }

    // Soft delete product by marking isActive false
    await db.update(productsTable).set({ isActive: false, updatedAt: new Date() }).where(eq(productsTable.id, productId));

    await productsService.invalidateCache(existing.handle);

    // Trigger instant storefront revalidation webhook
    triggerStorefrontRevalidation(
      [
        "/",
        "/products",
        "/collections/earrings",
        "/collections/necklaces",
        "/collections/new-arrivals",
        `/products/${existing.handle}`,
      ],
      ["products", "collections"],
    ).catch((err) => logger.warn("[REVALIDATE] async failure", err));

    logger.info(`Product ${existing.handle} marked inactive`);
    return { success: true, message: "Product deactivated successfully" };
  }
}

export const adminService = new AdminService();
