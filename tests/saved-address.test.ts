import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanCheckoutAddress, isSameAddress } from "../src/lib/saved-address";

const order = {
  full_name: "Priya Sharma",
  phone: "98765 43210",
  line1: "12, MG Road",
  line2: "",
  city: "Moradabad",
  state: "Uttar Pradesh",
  pincode: "244001",
  country: "India",
};

test("a complete checkout address is cleaned for saving", () => {
  const cleaned = cleanCheckoutAddress({ ...order, line1: "  12,   MG Road ", phone: "+91 98765-43210" });
  assert.equal(cleaned?.line1, "12, MG Road");
  assert.equal(cleaned?.phone, "9876543210");
  assert.equal(cleaned?.country, "India");
});

test("incomplete addresses and non-objects are not saved", () => {
  assert.equal(cleanCheckoutAddress({ ...order, city: " " }), null);
  assert.equal(cleanCheckoutAddress({ ...order, pincode: "2440" }), null);
  assert.equal(cleanCheckoutAddress(null), null);
  assert.equal(cleanCheckoutAddress("12 MG Road"), null);
});

test("non-text values are ignored and long values are capped", () => {
  const cleaned = cleanCheckoutAddress({ ...order, line2: { evil: true }, line1: "x".repeat(500) });
  assert.equal(cleaned?.line2, "");
  assert.equal(cleaned?.line1.length, 200);
});

test("the same address with different case or spacing counts as a match", () => {
  const saved = { ...cleanCheckoutAddress(order)!, line1: "12, mg  road", city: "MORADABAD" };
  assert.ok(isSameAddress(saved, cleanCheckoutAddress(order)!));
});

test("a different flat, pincode or recipient is a new address", () => {
  const base = cleanCheckoutAddress(order)!;
  assert.ok(!isSameAddress(base, { ...base, line2: "Flat 4B" }));
  assert.ok(!isSameAddress(base, { ...base, pincode: "244002" }));
  assert.ok(!isSameAddress(base, { ...base, full_name: "Rahul Sharma" }));
});

test("a saved row with a null line2 matches an empty one", () => {
  const base = cleanCheckoutAddress(order)!;
  assert.ok(isSameAddress({ ...base, line2: null as unknown as string }, base));
});
