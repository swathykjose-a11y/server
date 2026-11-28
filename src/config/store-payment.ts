/** Public store payment & default shipping identity. */
export const STORE_UPI = {
  payeeName: "Swathy Jose",
  vpa: "swathykjose-6@okhdfcbank",
  phone: "9619408985",
} as const;

export function buildUpiUri(amountInr: number, note: string): string {
  const amount = amountInr.toFixed(2);
  const query = [
    ["pa", STORE_UPI.vpa],
    ["pn", STORE_UPI.payeeName],
    ["am", amount],
    ["cu", "INR"],
    ["tn", note],
  ]
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
  return `upi://pay?${query}`;
}

export const FREE_SHIPPING_MIN_INR = 299;
export const SHIPPING_FEE_INR = 99;
export const MAX_LINE_QUANTITY = 10;

export interface ShippingSettings {
  freeDeliveryAbove: number;
  deliveryFee: number;
  borzoEnabled: boolean;
  borzoAutoBookOnVerify: boolean;
  borzoPickupAddress: string;
  borzoPickupName: string;
  borzoPickupPhone: string;
  borzoVehicleTypeId: number;
}

export const DEFAULT_SHIPPING_SETTINGS: ShippingSettings = {
  freeDeliveryAbove: FREE_SHIPPING_MIN_INR,
  deliveryFee: SHIPPING_FEE_INR,
  borzoEnabled: false,
  borzoAutoBookOnVerify: false,
  borzoPickupAddress: "",
  borzoPickupName: "Swathy Jose",
  borzoPickupPhone: "9619408985",
  borzoVehicleTypeId: 8, // Motorbike (up to 20 kg)
};
