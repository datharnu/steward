import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classicalKeyFromPrivate,
  createSiwqMessage,
  signSiwq,
  verifySiwq,
} from "@qorechain/qoresign";
import { fetchAuthenticators, fetchSpendingRules } from "@qorechain/sdk";
import { TESTNET } from "haven-pq-kit";
import { encodeFunctionData, hexToBytes, toHex, type Address, type Hex } from "viem";
import { QoreChainExecutor, StateStore } from "../agent/executor.js";
import {
  CourierInboxAdapter,
  FileInboxAdapter,
  onChainInvoiceState,
  onChainMemoPayments,
  onChainVendorKey,
  verifyInvoiceOffChain,
} from "../agent/inbox.js";
import { createDefaultPlanner, RuleBasedPlanner } from "../agent/planner.js";
import { ReceiptStore } from "../agent/receipt-store.js";
import { AllowlistedRelayer } from "../agent/relayer.js";
import { StewardAgent, createChainGateReader } from "../agent/runner.js";
import { clampDecision } from "../src/ts/policy.js";
import {
  createSealedMandate,
  type MandatePayload,
  type SealedMandate,
} from "../src/ts/mandate.js";
import {
  ACTION_APPROVE,
  ACTION_PAUSE,
  ACTION_PROPOSE,
  ACTION_UNPAUSE,
  ERC20_ABI,
  FUSD_ADDRESS,
  PAYGATE_ABI,
  PayGateOp,
  ZERO_BYTES32,
  approveArgsHash,
  encodeAddVendorParams,
  encodePayGateOwnerMessage,
  opHashOf,
} from "../src/ts/paygate.js";
import { signAuth } from "haven-pq-kit";
import {
  ensureAccount,
  evmClient,
  loadAccount,
  loadSealKeys,
  registerKem,
  registerMlDsa,
  sendScopedContractTx,
  withEvmWindow,
} from "./lib/chain.js";

function loadDeployment() {
  const path = "deployments/paygate.json";
  if (!existsSync(path)) throw new Error("missing deployments/paygate.json; run npm run deploy first");
  return JSON.parse(readFileSync(path, "utf8")) as {
    payGate: Address;
    token: Address;
    ownerCosmos: string;
    ownerEvm: Address;
    agentEvm: Address;
    timelockDelay: string;
    dailyCap: string;
    transactions: { hash: string; tier: string; note: string }[];
  };
}

/**
 * `run --dry-run`: the same adapter on a temporary copy of the inbox (so nothing is moved), then the
 * rule planner, the policy on a live read, and an eth_call of the PayGate call from `PayGate.agent()`.
 * No model call, no transaction, no receipt.
 */
async function dryRun(opts: {
  args: string[];
  courierDir?: string;
  dep: { payGate: Address };
  client: ReturnType<typeof evmClient>;
  mandate: MandatePayload;
  state: StateStore;
  ownerEvm: Address;
}): Promise<void> {
  const { client, dep, mandate } = opts;
  const src = opts.courierDir ?? "inbox";
  const tmp = mkdtempSync(join(tmpdir(), "steward-dry-"));
  if (existsSync(src)) {
    for (const f of readdirSync(src).filter((n) => n.endsWith(".json"))) copyFileSync(join(src, f), join(tmp, f));
  }
  const inbox = opts.courierDir
    ? new CourierInboxAdapter({
        dir: tmp,
        gate: dep.payGate,
        chainId: BigInt(TESTNET.evmChainId),
        vendorKey: onChainVendorKey(client),
        memoPayments: onChainMemoPayments(client),
        invoiceState: onChainInvoiceState(client, dep.payGate),
      })
    : new FileInboxAdapter(tmp);
  const items = await inbox.listPending();
  if (inbox instanceof CourierInboxAdapter) {
    for (const r of inbox.rejected()) console.log(`  would refuse ${r.id}: ${r.code ? `${r.code}: ` : ""}${r.reason}`);
  }
  const readGate = createChainGateReader(client, dep.payGate);
  const planner = new RuleBasedPlanner();
  const now = Math.floor(Date.now() / 1000);
  const payGateAgent = await client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "agent" });
  for (const item of items) {
    const inv = item.invoice;
    const [gate, sig] = await Promise.all([
      readGate(inv.vendor, inv.invoiceId),
      verifyInvoiceOffChain({ client, chainId: BigInt(TESTNET.evmChainId), gate: dep.payGate, invoice: inv }),
    ]);
    const spent = opts.state.spentForMandate(mandate.mandateId);
    const proposal = await planner.propose(inv, { mandate, mandateBudgetSpent: spent, gate, nowUnix: now });
    const decision = clampDecision({
      invoice: inv,
      vendorSigValid: sig.valid,
      mandate,
      mandateBudgetSpent: spent,
      gate,
      agentLocallyPaused: opts.state.data.locallyPaused,
      proposal,
      nowUnix: now,
    });
    let sim = "not simulated (no on-chain call)";
    if (decision.willExecuteOnChain && (decision.action === "pay" || decision.action === "queue")) {
      const data = encodeFunctionData({
        abi: PAYGATE_ABI,
        functionName: decision.action,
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
      try {
        await client.call({ account: payGateAgent, to: dep.payGate, data });
        sim = `eth_call ${decision.action} from PayGate.agent() ${payGateAgent}: accepted`;
      } catch (err) {
        sim = `eth_call reverted: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}`;
      }
    }
    console.log(
      `  ${item.id}: ${inv.amount} base units, vendor ${inv.vendor}; sig ${sig.valid ? "valid" : `INVALID (${sig.reason})`}; gate balance ${gate.gateBalance}; planner ${proposal.action}; policy ${decision.code} (${decision.action}); ${sim}`,
    );
  }
  console.log(`dry run: ${items.length} invoice(s) would be processed; nothing sent, nothing moved`);
  rmSync(tmp, { recursive: true, force: true });
}

/** `--planner rule` forces the rule-based planner (no model call, whatever keys are set). */
function plannerFor(args: string[]) {
  const at = args.indexOf("--planner");
  if (at < 0) return createDefaultPlanner();
  const kind = args[at + 1];
  if (kind === "rule") return new RuleBasedPlanner();
  if (kind === "default") return createDefaultPlanner();
  throw new Error(`--planner must be rule or default, got ${kind}`);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const ownerName = process.env.STEWARD_OWNER ?? "spike";
  const agentName = process.env.STEWARD_AGENT ?? "steward-agent";
  const vendorName = process.env.STEWARD_VENDOR ?? "steward-vendor";

  if (!cmd || cmd === "--help") {
    console.log(
      [
        "Usage: npm run cli -- <command>",
        "  init                                      create owner/agent/vendor secrets if missing",
        "  register <name>                           register ML-DSA-87 + ML-KEM-1024 on testnet",
        "  mandate <vendorEvm[,vendorEvm…]> <budgetBase> <perInv> create signed+sealed Mandate for agent",
        "  vendor add <vendorEvm> <payout> <cap>     propose AddVendor on PayGate (ML-DSA PqAuth)",
        "  vendor exec <vendorEvm> <payout> <cap>    execute AddVendor after timelock",
        "  approve-queued <vendorEvm> <invoiceId>    owner ML-DSA approval of a queued invoice",
        "  pause | resume                            SIWQ off-chain agent pause/resume (no tx)",
        "  pause-gate | resume-gate                  on-chain PayGate.pause/unpause (ML-DSA PqAuth)",
        "  status                                    show PayGate, rules, and local agent state",
        "  run [--courier <dir>] [--planner rule] [--record <deployments/x.json>]",
        "                                            process inbox/ (or a Courier drop directory) once with StewardAgent;",
        "                                            --planner rule never calls a model; --record appends each tx hash for npm run evidence;",
        "                                            --dry-run works on a copy of the directory: rule planner, policy and an eth_call of",
        "                                            the agent's PayGate call; no transaction, no receipt, nothing moved",
      ].join("\n"),
    );
    return;
  }

  if (cmd === "init") {
    await ensureAccount(ownerName);
    await ensureAccount(agentName);
    await ensureAccount(vendorName);
    return;
  }

  if (cmd === "register") {
    const target = args[0] ?? ownerName;
    await registerMlDsa(target);
    await registerKem(target);
    return;
  }

  if (cmd === "mandate") {
    const [vendorAddr, budgetStr = "5000000000", maxPerInvStr = "1000000000"] = args;
    if (!vendorAddr) throw new Error("usage: mandate <vendorEvm> [budgetBase] [perInvoiceBase]");
    const dep = loadDeployment();
    const owner = await loadAccount(ownerName);
    const agent = await loadAccount(agentName);
    const agentSeal = loadSealKeys(agentName);
    const now = Math.floor(Date.now() / 1000);
    const payload: MandatePayload = {
      version: 1,
      mandateId: `mandate-${now}`,
      chainId: TESTNET.chainId,
      gate: dep.payGate,
      ownerCosmos: owner.cosmos,
      ownerEvm: owner.evm as Address,
      agentCosmos: agent.cosmos,
      agentReceiptPubkeyHex: toHex(agent.pqc.publicKey),
      budgetTotal: budgetStr,
      maxPerInvoice: maxPerInvStr,
      allowedVendors: vendorAddr.split(",").map((v) => v.trim() as Address),
      payBeforeDueHours: 0,
      allowPastDue: false,
      issuedAt: now - 10,
      expiresAt: now + 7 * 86400,
    };
    const sealed = createSealedMandate({
      payload,
      ownerClassicalKey: classicalKeyFromPrivate(hexToBytes(owner.privateKey as Hex), "eth_secp256k1"),
      ownerPqSecretKey: owner.pqc.secretKey,
      agentRecipient: { mlkemPublicKey: agentSeal.mlkemPublicKey, x25519PublicKey: agentSeal.x25519PublicKey },
    });
    mkdirSync("agent-state", { recursive: true });
    writeFileSync("agent-state/mandate.json", `${JSON.stringify(sealed, null, 2)}\n`);
    console.log(`wrote signed & sealed mandate ${payload.mandateId} -> agent-state/mandate.json`);
    return;
  }

  if (cmd === "vendor") {
    const sub = args[0];
    const [vendorAddr, payoutAddr, capStr = "1000000000"] = args.slice(1);
    if (!sub || !vendorAddr || !payoutAddr) {
      throw new Error("usage: vendor <add|exec> <vendorEvm> <payoutEvm> [capBase]");
    }
    const dep = loadDeployment();
    const owner = await loadAccount(ownerName);
    const client = evmClient();
    const params = encodeAddVendorParams(vendorAddr as Address, payoutAddr as Address, BigInt(capStr));
    if (sub === "add") {
      const nonce = await client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "ownerNonce" });
      const deadline = BigInt(Math.floor(Date.now() / 1000)) + 3600n;
      const opHash = opHashOf(PayGateOp.AddVendor, params);
      const { signature } = signAuth(owner.pqc.secretKey, {
        chainId: BigInt(TESTNET.evmChainId),
        contract: dep.payGate,
        signer: owner.evm as Address,
        action: ACTION_PROPOSE,
        nonce,
        deadline,
        argsHash: opHash,
      });
      const data = encodeFunctionData({
        abi: PAYGATE_ABI,
        functionName: "propose",
        args: [PayGateOp.AddVendor, params, deadline, signature],
      });
      const { result } = await withEvmWindow(
        ownerName,
        { txs: 1, maxValueUqor: "2000000", targets: [dep.payGate] },
        async (acc) => sendScopedContractTx({ account: acc, to: dep.payGate, data }),
      );
      console.log(`proposed AddVendor opHash=${opHash} tx=${result}`);
      return;
    }
    if (sub === "exec") {
      const data = encodeFunctionData({
        abi: PAYGATE_ABI,
        functionName: "execute",
        args: [PayGateOp.AddVendor, params],
      });
      const { result } = await withEvmWindow(
        ownerName,
        { txs: 1, maxValueUqor: "2000000", targets: [dep.payGate] },
        async (acc) => sendScopedContractTx({ account: acc, to: dep.payGate, data }),
      );
      console.log(`executed AddVendor tx=${result}`);
      return;
    }
    throw new Error(`unknown vendor subcommand ${sub}`);
  }

  if (cmd === "approve-queued") {
    const [vendorAddr, invoiceId] = args;
    if (!vendorAddr || !invoiceId) throw new Error("usage: approve-queued <vendorEvm> <invoiceIdHex>");
    const dep = loadDeployment();
    const owner = await loadAccount(ownerName);
    const client = evmClient();
    const key = await client.readContract({
      address: dep.payGate,
      abi: PAYGATE_ABI,
      functionName: "invoiceKey",
      args: [vendorAddr as Address, invoiceId as Hex],
    });
    const [payee, amount] = await client.readContract({
      address: dep.payGate,
      abi: PAYGATE_ABI,
      functionName: "queued",
      args: [key],
    });
    const nonce = await client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "ownerNonce" });
    const deadline = BigInt(Math.floor(Date.now() / 1000)) + 3600n;
    const argsHash = approveArgsHash(vendorAddr as Address, invoiceId as Hex, payee, amount);
    const { signature } = signAuth(owner.pqc.secretKey, {
      chainId: BigInt(TESTNET.evmChainId),
      contract: dep.payGate,
      signer: owner.evm as Address,
      action: ACTION_APPROVE,
      nonce,
      deadline,
      argsHash,
    });
    const data = encodeFunctionData({
      abi: PAYGATE_ABI,
      functionName: "approveQueued",
      args: [vendorAddr as Address, invoiceId as Hex, deadline, signature],
    });
    const { result } = await withEvmWindow(
      ownerName,
      { txs: 1, maxValueUqor: "2000000", targets: [dep.payGate] },
      async (acc) => sendScopedContractTx({ account: acc, to: dep.payGate, data }),
    );
    console.log(`approved queued invoice ${invoiceId} tx=${result}`);
    return;
  }

  if (cmd === "pause" || cmd === "resume") {
    const owner = await loadAccount(ownerName);
    const state = new StateStore();
    const nonce = `siwq-${Date.now()}`;
    const msg = createSiwqMessage({
      domain: "steward.haven.local",
      address: owner.cosmos,
      statement: cmd === "pause" ? "Pause Steward agent locally" : "Resume Steward agent locally",
      uri: "https://steward.haven.local/control",
      chainId: TESTNET.chainId,
      nonce,
      issuedAt: new Date().toISOString(),
    });
    const sig = signSiwq({
      message: msg,
      classicalKey: classicalKeyFromPrivate(hexToBytes(owner.privateKey as Hex), "eth_secp256k1"),
      pqKey: { secretKey: owner.pqc.secretKey },
    });
    verifySiwq({
      message: msg,
      signature: sig,
      domain: "steward.haven.local",
      nonce,
      chainId: TESTNET.chainId,
      pqPublicKey: owner.pqc.publicKey,
    });
    state.data.locallyPaused = cmd === "pause";
    state.save();
    console.log(`agent ${cmd}d via SIWQ (no on-chain transaction)`);
    return;
  }

  if (cmd === "pause-gate" || cmd === "resume-gate") {
    const dep = loadDeployment();
    const owner = await loadAccount(ownerName);
    const client = evmClient();
    const nonce = await client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "ownerNonce" });
    const deadline = BigInt(Math.floor(Date.now() / 1000)) + 3600n;
    const action = cmd === "pause-gate" ? ACTION_PAUSE : ACTION_UNPAUSE;
    const { signature } = signAuth(owner.pqc.secretKey, {
      chainId: BigInt(TESTNET.evmChainId),
      contract: dep.payGate,
      signer: owner.evm as Address,
      action,
      nonce,
      deadline,
      argsHash: ZERO_BYTES32,
    });
    const data = encodeFunctionData({
      abi: PAYGATE_ABI,
      functionName: cmd === "pause-gate" ? "pause" : "unpause",
      args: [deadline, signature],
    });
    const { result } = await withEvmWindow(
      ownerName,
      { txs: 1, maxValueUqor: "2000000", targets: [dep.payGate] },
      async (acc) => sendScopedContractTx({ account: acc, to: dep.payGate, data }),
    );
    console.log(`PayGate ${cmd} tx=${result}`);
    return;
  }

  if (cmd === "status") {
    const dep = loadDeployment();
    const client = evmClient();
    const [owner, agent, paused, dailyCap, spentToday, balance, rules, auths] = await Promise.all([
      client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "owner" }),
      client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "agent" }),
      client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "paused" }),
      client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "dailyCap" }),
      client.readContract({ address: dep.payGate, abi: PAYGATE_ABI, functionName: "spentToday" }),
      client.readContract({ address: FUSD_ADDRESS, abi: ERC20_ABI, functionName: "balanceOf", args: [dep.payGate] }),
      fetchSpendingRules({ rest: TESTNET.rest, address: dep.ownerCosmos }).catch(() => ({ rules: [] })),
      fetchAuthenticators({ rest: TESTNET.rest, address: dep.ownerCosmos }).catch(() => []),
    ]);
    const state = new StateStore();
    console.log(
      JSON.stringify(
        {
          payGate: dep.payGate,
          owner,
          agent,
          paused,
          dailyCap: dailyCap.toString(),
          spentToday: spentToday.toString(),
          fusdBalance: balance.toString(),
          spendingRules: rules.rules,
          authenticators: auths.map((key) => ({
            label: key.label,
            revoked: key.revoked,
            expiryUnix: key.expiryUnix.toString(),
            permissions: key.permissions,
          })),
          localState: state.data,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "run") {
    const dep = loadDeployment();
    if (!existsSync("agent-state/mandate.json")) throw new Error("missing agent-state/mandate.json; run mandate first");
    const sealed = JSON.parse(readFileSync("agent-state/mandate.json", "utf8")) as SealedMandate;
    const owner = await loadAccount(ownerName);
    const agent = await loadAccount(agentName);
    const agentSeal = loadSealKeys(agentName);
    const client = evmClient();
    const state = new StateStore();
    const receipts = new ReceiptStore("agent-state/receipts.jsonl", agent.pqc.publicKey);
    const relayer = new AllowlistedRelayer({
      relayerAccount: owner,
      expectedOwnerCosmos: owner.cosmos,
      allowedGate: dep.payGate,
    });
    const executor = new QoreChainExecutor({
      publicClient: client,
      gate: dep.payGate,
      ownerCosmos: owner.cosmos,
      agentKey: agent,
      relayer,
      state,
    });
    const runner = new StewardAgent({
      chainId: TESTNET.chainId,
      evmChainId: BigInt(TESTNET.evmChainId),
      gate: dep.payGate,
      ownerCosmos: owner.cosmos,
      ownerEvm: owner.evm as Address,
      agentAccount: agent,
      agentSealKeys: agentSeal,
      publicClient: client,
      planner: plannerFor(args),
      executor,
      state,
      receipts,
    });
    const mandate = await runner.loadMandate(sealed);
    const courierAt = args.indexOf("--courier");
    const courier =
      courierAt >= 0
        ? new CourierInboxAdapter({
            dir: args[courierAt + 1] ?? "courier-inbox",
            gate: dep.payGate,
            chainId: BigInt(TESTNET.evmChainId),
            vendorKey: onChainVendorKey(client),
            memoPayments: onChainMemoPayments(client),
            invoiceState: onChainInvoiceState(client, dep.payGate),
          })
        : undefined;
    if (args.includes("--dry-run")) {
      await dryRun({ args, courierDir: courierAt >= 0 ? (args[courierAt + 1] ?? "courier-inbox") : undefined, dep, client, mandate, state, ownerEvm: owner.evm as Address });
      return;
    }
    const out = await runner.drainInbox(courier ?? new FileInboxAdapter("inbox"), mandate);
    for (const r of courier?.rejected() ?? []) console.log(`  refused ${r.id}: ${r.code ? `${r.code}: ` : ""}${r.reason}`);
    console.log(`processed ${out.length} invoice(s) with planner ${out[0]?.body.planner ?? "-"}`);
    for (const r of out) {
      console.log(`  seq=${r.body.seq} action=${r.body.finalAction} code=${r.body.decisionCode} tx=${r.body.txHash ?? "-"}`);
    }
    const recordAt = args.indexOf("--record");
    if (recordAt >= 0) {
      const path = args[recordAt + 1];
      if (!path || !/^deployments\/[a-z0-9-]+\.json$/.test(path) || !existsSync(path)) {
        throw new Error("--record needs an existing deployments/<name>.json");
      }
      const doc = JSON.parse(readFileSync(path, "utf8")) as { transactions: { hash: string; tier: string; note: string }[] };
      for (const r of out) {
        if (!r.body.txHash) continue;
        if (r.body.txStatus !== "confirmed" && r.body.txStatus !== "failed_execution") {
          console.log(`  not recorded: ${r.body.txHash} has status ${r.body.txStatus}; check it by hand`);
          continue;
        }
        const landed = r.body.txStatus === "confirmed";
        doc.transactions.push({
          hash: r.body.txHash,
          tier: landed ? "pqc" : "refused",
          note: `agent ${r.body.finalAction} ${r.body.decisionCode} via ${courier ? "Courier drop directory" : "file inbox"} (planner ${r.body.planner ?? "?"}, receipt seq ${r.body.seq})`,
        });
      }
      writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
      console.log(`recorded ${out.filter((r) => r.body.txHash).length} transaction(s) in ${path}`);
    }
    return;
  }

  throw new Error(`unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
