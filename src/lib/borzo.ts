import { env } from "../config/env.js";
import { logger } from "./logger.js";
import { AppError } from "../middlewares/error-handler.js";

export interface BorzoPoint {
  address: string;
  contact_person: {
    phone: string;
    name?: string;
  };
  client_order_id?: string;
  note?: string;
}

export interface BorzoOrderResponse {
  is_successful: boolean;
  errors?: string[];
  parameter_errors?: Record<string, unknown>;
  warnings?: string[];
  parameter_warnings?: Record<string, unknown>;
  order?: {
    order_id: number;
    order_name: string | null;
    status: string | null;
    status_description: string | null;
    payment_amount: string | null;
    delivery_fee_amount: string | null;
    points: Array<{
      point_id: number | null;
      address: string;
      tracking_url: string | null;
    }>;
  };
}

export class BorzoService {
  private getBaseUrl(): string {
    const mode = process.env.BORZO_ENV || env.BORZO_ENV || "test";
    return mode === "production"
      ? "https://robot-in.borzodelivery.com/api/business/1.8"
      : "https://robotapitest-in.borzodelivery.com/api/business/1.8";
  }

  private getToken(): string | undefined {
    return process.env.BORZO_AUTH_TOKEN || env.BORZO_AUTH_TOKEN;
  }

  isConfigured(): boolean {
    return Boolean(this.getToken()?.trim());
  }

  private formatPhone(phone: string): string {
    const digits = phone.replace(/[^0-9]/g, "");
    if (digits.length === 10) return `91${digits}`;
    return digits;
  }

  private async request<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    const token = this.getToken();
    if (!token) {
      throw new AppError(
        "BORZO_AUTH_TOKEN is not configured on the server",
        400,
        "BORZO_NOT_CONFIGURED",
      );
    }

    const res = await fetch(`${this.getBaseUrl()}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-DV-Auth-Token": token,
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = (await res.json().catch(() => null)) as BorzoOrderResponse | null;
    if (!res.ok || !data?.is_successful) {
      logger.warn(`Borzo API ${path} failed`, { status: res.status, data });
      const errMsg =
        data?.errors?.join(", ") ||
        `Borzo API error (${res.status})`;
      throw new AppError(`Borzo delivery error: ${errMsg}`, 400, "BORZO_API_ERROR", data);
    }

    return data as T;
  }

  async calculateOrder(params: {
    matter: string;
    pickupAddress: string;
    pickupPhone: string;
    pickupName: string;
    dropoffAddress: string;
    dropoffPhone: string;
    dropoffName: string;
    clientOrderId?: string;
    vehicleTypeId?: number;
  }) {
    const payload = {
      type: "standard",
      matter: params.matter.slice(0, 5000),
      vehicle_type_id: params.vehicleTypeId || 8,
      is_contact_person_notification_enabled: true,
      points: [
        {
          address: params.pickupAddress.slice(0, 350),
          contact_person: {
            phone: this.formatPhone(params.pickupPhone),
            name: params.pickupName.slice(0, 350),
          },
        },
        {
          address: params.dropoffAddress.slice(0, 350),
          contact_person: {
            phone: this.formatPhone(params.dropoffPhone),
            name: params.dropoffName.slice(0, 350),
          },
          client_order_id: params.clientOrderId?.slice(0, 32),
        },
      ],
    };

    const res = await this.request<BorzoOrderResponse>("/calculate-order", payload);
    return {
      deliveryFeeAmount: res.order?.delivery_fee_amount || "0.00",
      paymentAmount: res.order?.payment_amount || "0.00",
      warnings: res.warnings || [],
      order: res.order,
    };
  }

  async createOrder(params: {
    matter: string;
    pickupAddress: string;
    pickupPhone: string;
    pickupName: string;
    dropoffAddress: string;
    dropoffPhone: string;
    dropoffName: string;
    clientOrderId?: string;
    vehicleTypeId?: number;
    note?: string;
  }) {
    const payload = {
      type: "standard",
      matter: params.matter.slice(0, 5000),
      vehicle_type_id: params.vehicleTypeId || 8,
      is_contact_person_notification_enabled: true,
      points: [
        {
          address: params.pickupAddress.slice(0, 350),
          contact_person: {
            phone: this.formatPhone(params.pickupPhone),
            name: params.pickupName.slice(0, 350),
          },
        },
        {
          address: params.dropoffAddress.slice(0, 350),
          contact_person: {
            phone: this.formatPhone(params.dropoffPhone),
            name: params.dropoffName.slice(0, 350),
          },
          client_order_id: params.clientOrderId?.slice(0, 32),
          note: params.note || undefined,
        },
      ],
    };

    const res = await this.request<BorzoOrderResponse>("/create-order", payload);
    const order = res.order;
    return {
      borzoOrderId: order?.order_id,
      borzoOrderName: order?.order_name || String(order?.order_id || ""),
      status: order?.status || "available",
      deliveryFeeAmount: order?.delivery_fee_amount || "0.00",
      paymentAmount: order?.payment_amount || "0.00",
      trackingUrl: order?.points?.[1]?.tracking_url || order?.points?.[0]?.tracking_url || null,
    };
  }

  async cancelOrder(borzoOrderId: number) {
    return this.request<BorzoOrderResponse>("/cancel-order", {
      order_id: borzoOrderId,
    });
  }
}

export const borzoService = new BorzoService();
