import { existsSync, readFileSync } from "node:fs";
import { pqcSign, deriveUnifiedAccount, generateMnemonic } from "@qorechain/sdk";
import { encodeInvoice } from "haven-pq-kit";
import { beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, hexToBytes, keccak256, toBytes, toHex, type Address, type Hex } from "viem";
import { parseCourierDrop } from "../agent/inbox.js";
import { FUSD_ADDRESS, PAYGATE_ABI } from "../src/ts/paygate.js";
import { type InvoiceRecord } from "../src/ts/policy.js";
import {
  COURIER_DELIVERY_FILE,
  checkCourierDelivery,
  encodeReceiptMessage,
  payCalldataMismatches,
  verifyCourierInvoice,
  verifyDeliveryReceipt,
  type CourierDeliveryRecord,
  type DeliveryReceipt,
} from "../scripts/lib/courier-evidence.js";

const GATE = "0xb0c44d0a628c4593314a5c3c113d27f2d1842a05" as Address;

let vendor: Awaited<ReturnType<typeof deriveUnifiedAccount>>;
let payer: Awaited<ReturnType<typeof deriveUnifiedAccount>>;
let invoice: InvoiceRecord;
let receipt: DeliveryReceipt;

function payData(inv: InvoiceRecord, fn: "pay" | "queue" = "pay"): Hex {
  return encodeFunctionData({
    abi: PAYGATE_ABI,
    functionName: fn,
    args: [
      {
        vendor: inv.vendor,
        payee: inv.payee,
        token: inv.token,
        amount: BigInt(inv.amount),
        invoiceId: inv.invoiceId,
        dueDate: BigInt(inv.dueDate),
        memoHash: inv.memoHash,
      },
      inv.vendorSig,
    ],
  });
}

function record(transactions: CourierDeliveryRecord["transactions"] = []): CourierDeliveryRecord {
  return {
    network: "qorechain-diana",
    evmChainId: 9800,
    recordedAt: "2026-11-30T00:00:00Z",
    purpose: "test",
    courier: { repo: "", relay: "", directory: "", deliveryReceipts: "", vendorBundleHash: "", vendorBundleExpiry: 0 },
    sender: { name: "v", evm: vendor.evm },
    recipient: { name: "p", evm: payer.evm },
    conversationId: receipt.conversationId,
    openingCiphertextHash: `0x${"11".repeat(32)}`,
    invoiceMessage: { counter: receipt.counter, ciphertextHash: receipt.ciphertextHash, dropFile: "x" },
    invoice,
    invoiceLabel: "t",
    deliveryReceipt: receipt,
    receiptMessageCiphertextHash: `0x${"22".repeat(32)}`,
    checks: {},
    transactions,
  };
}

beforeAll(async () => {
  vendor = await deriveUnifiedAccount(generateMnemonic(256));
  payer = await deriveUnifiedAccount(generateMnemonic(256));
  const memo = "courier test invoice";
  const base = {
    vendor: vendor.evm as Address,
    payee: vendor.evm as Address,
    token: FUSD_ADDRESS as Address,
    amount: "150",
    invoiceId: keccak256(toBytes("courier-test-1")),
    dueDate: 1_900_000_000,
    memoHash: keccak256(toBytes(memo)),
  };
  const message = encodeInvoice({ chainId: 9800n, gate: GATE, ...base, amount: 150n, dueDate: BigInt(base.dueDate) });
  invoice = { ...base, memoText: memo, vendorSig: toHex(pqcSign(vendor.pqc.secretKey, hexToBytes(message))) };
  const unsigned = {
    conversationId: `0x${"ab".repeat(32)}` as Hex,
    counter: 0,
    ciphertextHash: `0x${"cd".repeat(32)}` as Hex,
    recipient: (payer.evm as string).toLowerCase(),
  };
  receipt = { ...unsigned, signature: toHex(pqcSign(payer.pqc.secretKey, hexToBytes(encodeReceiptMessage(unsigned)))) };
});

describe("Courier delivery evidence", () => {
  it("verifies the delivery receipt only under the recipient's ML-DSA-87 key and exact fields", () => {
    expect(verifyDeliveryReceipt(receipt, payer.pqc.publicKey)).toBe(true);
    expect(verifyDeliveryReceipt(receipt, vendor.pqc.publicKey)).toBe(false);
    expect(verifyDeliveryReceipt({ ...receipt, counter: 1 }, payer.pqc.publicKey)).toBe(false);
    expect(verifyDeliveryReceipt({ ...receipt, ciphertextHash: `0x${"ce".repeat(32)}` }, payer.pqc.publicKey)).toBe(false);
    expect(verifyDeliveryReceipt(receipt, payer.pqc.publicKey, 1n)).toBe(false);
  });

  it("binds the invoice signature to this gate", () => {
    expect(verifyCourierInvoice(invoice, vendor.pqc.publicKey, GATE)).toBe(true);
    expect(verifyCourierInvoice(invoice, vendor.pqc.publicKey, "0x0000000000000000000000000000000000000001")).toBe(false);
    expect(verifyCourierInvoice({ ...invoice, amount: "151" }, vendor.pqc.publicKey, GATE)).toBe(false);
  });

  it("matches PayGate.pay calldata field by field", () => {
    expect(payCalldataMismatches(payData(invoice), invoice)).toEqual([]);
    expect(payCalldataMismatches(payData({ ...invoice, amount: "151" }), invoice)).toEqual(["amount"]);
    expect(payCalldataMismatches(payData(invoice, "queue"), invoice)).toEqual(["calls queue, not pay"]);
    expect(payCalldataMismatches("0x12345678", invoice)).toEqual(["calldata is not a PayGate call"]);
  });

  it("passes a delivered and paid invoice, and fails a payment of something else", async () => {
    const deps = {
      gate: GATE,
      mldsaKey: async (evm: Address) => (evm.toLowerCase() === (vendor.evm as string).toLowerCase() ? vendor.pqc.publicKey : payer.pqc.publicKey),
      executeEvm: async (hash: string) => ({ to: GATE, data: hash === "GOOD" ? payData(invoice) : payData({ ...invoice, payee: payer.evm as Address }) }),
      invoiceState: async () => 2,
    };
    const ok = await checkCourierDelivery(record([{ hash: "GOOD", tier: "pqc", note: "" }]), deps);
    expect(ok.every((r) => r.ok)).toBe(true);
    expect(ok).toHaveLength(4);
    const bad = await checkCourierDelivery(record([{ hash: "BAD", tier: "pqc", note: "" }]), deps);
    expect(bad.find((r) => r.name.includes("BAD"))?.ok).toBe(false);
    const unpaid = await checkCourierDelivery(record([{ hash: "GOOD", tier: "pqc", note: "" }]), { ...deps, invoiceState: async () => 0 });
    expect(unpaid.at(-1)?.ok).toBe(false);
    const pending = await checkCourierDelivery(record(), deps);
    expect(pending.every((r) => r.ok)).toBe(true);
    expect(pending.at(-1)?.detail).toMatch(/not recorded yet/);
  });

  it.runIf(existsSync(COURIER_DELIVERY_FILE))("the recorded live delivery parses as a Courier drop and carries the vendor's valid signature", () => {
    const rec = JSON.parse(readFileSync(COURIER_DELIVERY_FILE, "utf8")) as CourierDeliveryRecord;
    const vendorPubkey = JSON.parse(readFileSync("fixtures/clean-invoice.json", "utf8")).vendorPubkey as Hex;
    expect(rec.invoice.vendor.toLowerCase()).toBe("0xf09cc23e992a4591a456836d7223655399d0bb90");
    expect(verifyCourierInvoice(rec.invoice, hexToBytes(vendorPubkey), GATE)).toBe(true);
    expect(rec.deliveryReceipt.ciphertextHash).toBe(rec.invoiceMessage.ciphertextHash);
    const dropPath = existsSync(rec.invoiceMessage.dropFile)
      ? rec.invoiceMessage.dropFile
      : rec.invoiceMessage.dropFile.replace(/([^/]+)$/, "processed/$1");
    if (existsSync(dropPath)) {
      const parsed = parseCourierDrop(JSON.parse(readFileSync(dropPath, "utf8")), { gate: GATE });
      expect(parsed.kind).toBe("invoice");
      if (parsed.kind === "invoice") {
        expect(parsed.ciphertextHash).toBe(rec.invoiceMessage.ciphertextHash);
        expect(parsed.invoice).toEqual(rec.invoice);
      }
    }
  });
});
