import { parseAbiItem, type Address, type Hex, type PublicClient } from "viem";

/**
 * Courier's `MemoPay` on qorechain-diana (courier/deployments/memo-pay.json).
 * `pay(token, payee, amount, ciphertextHash)` moves fUSD and records
 * `keccak256(abi.encode(payer, ciphertextHash))`. It stores no invoice id, no vendor and no memo hash.
 * The only public trace of a payment is the `Paid` event below; the `payment(payer, hash)` view
 * needs the payer, which Steward does not know, so the check scans events.
 */
export const MEMOPAY_ADDRESS: Address = "0x0fef978df64a5516e9f52ba1f4b2bbea6b7bd98c";
/** Block of the MemoPay deploy tx `0x09200f26…19145`. No `Paid` event can be older. */
export const MEMOPAY_DEPLOY_BLOCK = 10_394_397n;
/** The public EVM RPC refuses `eth_getLogs` over more than 10,000 blocks (inclusive). */
export const MAX_LOG_RANGE = 10_000n;

export const MEMOPAY_PAID_EVENT = parseAbiItem(
  "event Paid(address indexed payer, address indexed payee, bytes32 indexed ciphertextHash, address token, uint256 amount)",
);

export type MemoPayPayment = {
  payer: Address;
  payee: Address;
  ciphertextHash: Hex;
  token: Address;
  amount: bigint;
  txHash?: Hex;
  blockNumber?: bigint;
};

/** The two RPC calls the scan needs. `logReaderFrom` wraps a viem client; tests pass a fake. */
export interface MemoPayLogReader {
  getBlockNumber(): Promise<bigint>;
  getPaidLogs(range: { address: Address; fromBlock: bigint; toBlock: bigint }): Promise<MemoPayPayment[]>;
}

export function logReaderFrom(client: PublicClient): MemoPayLogReader {
  return {
    getBlockNumber: () => client.getBlockNumber(),
    async getPaidLogs({ address, fromBlock, toBlock }) {
      const logs = await client.getLogs({ address, event: MEMOPAY_PAID_EVENT, fromBlock, toBlock, strict: true });
      return logs.map((log) => ({
        payer: log.args.payer,
        payee: log.args.payee,
        ciphertextHash: log.args.ciphertextHash,
        token: log.args.token,
        amount: log.args.amount,
        txHash: log.transactionHash ?? undefined,
        blockNumber: log.blockNumber ?? undefined,
      }));
    },
  };
}

/**
 * Every `Paid` event MemoPay has emitted, read in inclusive windows of at most 10,000 blocks
 * from the deploy block to the current head. Any RPC error rejects the whole scan: a partial
 * scan is never returned, so a caller cannot mistake "not read" for "not paid".
 */
export async function scanMemoPayPayments(
  reader: MemoPayLogReader,
  opts: { address?: Address; fromBlock?: bigint; chunk?: bigint; concurrency?: number } = {},
): Promise<MemoPayPayment[]> {
  const address = opts.address ?? MEMOPAY_ADDRESS;
  const from = opts.fromBlock ?? MEMOPAY_DEPLOY_BLOCK;
  const chunk = opts.chunk ?? MAX_LOG_RANGE;
  if (chunk < 1n || chunk > MAX_LOG_RANGE) throw new Error(`log chunk must be 1..${MAX_LOG_RANGE} blocks`);
  const head = await reader.getBlockNumber();
  const ranges: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (let start = from; start <= head; start += chunk) {
    const end = start + chunk - 1n;
    ranges.push({ fromBlock: start, toBlock: end > head ? head : end });
  }
  const results: MemoPayPayment[][] = new Array(ranges.length);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const i = next++;
      results[i] = await reader.getPaidLogs({ address, ...ranges[i] });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 4) }, worker));
  return results.flat();
}

export type MemoPayMatch =
  | { kind: "ciphertext"; payment: MemoPayPayment }
  | { kind: "same-terms"; payment: MemoPayPayment };

/**
 * Find a MemoPay payment of this invoice.
 *  - `ciphertext`: a `Paid` event carries the ciphertext hash of the very Courier message that
 *    delivered this invoice (Courier's `Received.ciphertextHash`, the word `pay-memo` passes to
 *    `MemoPay.pay`). Any payer counts.
 *  - `same-terms`: MemoPay stores no invoice id, so the same invoice re-sent in another Courier
 *    message (new ciphertext) or dropped as a bare payload cannot be matched exactly. A payment
 *    of the same amount of the same token to the same payee is treated as this invoice.
 */
export function findMemoPayment(
  payments: readonly MemoPayPayment[],
  invoice: { payee: string; token: string; amount: string; ciphertextHash?: string },
): MemoPayMatch | undefined {
  const hash = invoice.ciphertextHash?.toLowerCase();
  if (hash) {
    const exact = payments.find((p) => p.ciphertextHash.toLowerCase() === hash);
    if (exact) return { kind: "ciphertext", payment: exact };
  }
  const amount = BigInt(invoice.amount);
  const same = payments.find(
    (p) =>
      p.payee.toLowerCase() === invoice.payee.toLowerCase() &&
      p.token.toLowerCase() === invoice.token.toLowerCase() &&
      p.amount === amount,
  );
  return same ? { kind: "same-terms", payment: same } : undefined;
}
