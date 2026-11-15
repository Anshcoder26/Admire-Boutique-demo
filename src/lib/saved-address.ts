/** Remembering checkout addresses in the customer's address book (pure, so it's unit-testable). */

export const MAX_SAVED_ADDRESSES = 20;

export type AddressFields = {
  full_name: string;
  phone: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
  country: string;
};

const FIELD_MAX = 200;
const text = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, FIELD_MAX) : "");

/** The address fields from an order, cleaned; null if it isn't complete enough to save. */
export function cleanCheckoutAddress(input: unknown): AddressFields | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const address: AddressFields = {
    full_name: text(raw.full_name),
    phone: text(raw.phone).replace(/\D/g, "").slice(-10),
    line1: text(raw.line1),
    line2: text(raw.line2),
    city: text(raw.city),
    state: text(raw.state),
    pincode: text(raw.pincode),
    country: text(raw.country) || "India",
  };
  if (!address.full_name || !address.line1 || !address.city || !address.state || !/^\d{6}$/.test(address.pincode)) {
    return null;
  }
  return address;
}

const comparable = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** Same delivery address, ignoring case and spacing. */
export function isSameAddress(a: Partial<AddressFields>, b: Partial<AddressFields>): boolean {
  const keys: Array<keyof AddressFields> = ["full_name", "phone", "line1", "line2", "city", "state", "pincode"];
  return keys.every((key) => comparable(a[key]) === comparable(b[key]));
}
