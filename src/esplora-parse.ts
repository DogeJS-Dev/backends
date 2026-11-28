import type { JsonValue } from './json.js';
import type { Transaction, TxInput, TxOutput, TxPrevout, TxStatus, Utxo } from './types.js';
import { asArray, asBool, asHex, asKoinu, asObject, asSafeInt, asString, asTxid, bad, opt, type JsonObject } from './validate.js';

/*
 * Esplora JSON shapes (electrs-doge, src/rest.rs in a local clone of electrs-doge):
 *   TransactionValue  {txid, version, locktime, vin[], vout[], size, weight, fee, status?}     rest.rs:119-130
 *   TxInValue         {txid, vout, prevout: TxOutValue|null, scriptsig, scriptsig_asm, is_coinbase, sequence, ...}  rest.rs:178-199
 *   TxOutValue        {scriptpubkey, scriptpubkey_asm, scriptpubkey_type, scriptpubkey_address?, value}  rest.rs:255-285
 *   is_coinbase = previous_output.is_null() (src/util/transaction.rs:54); prevout is only filled for non-null outpoints (has_prevout, :61).
 *   fee = 0 for a coinbase, else sum(prevout values) - sum(output values) (src/util/fees.rs:31-42).
 */

export const NULL_TXID = '0'.repeat(64);
export const U32_MAX = 0xffffffff;
const MAX_IO = 100_000;

export function parseStatus(v: JsonValue | undefined, path: string): TxStatus {
  const o = asObject(v, path);
  const confirmed = asBool(o.confirmed, `${path}.confirmed`);
  const status: TxStatus = { confirmed };
  if (confirmed) {
    const h = opt(o, 'block_height');
    const hash = opt(o, 'block_hash');
    const time = opt(o, 'block_time');
    if (h === undefined) return bad(`${path}.block_height`, 'present for a confirmed transaction');
    status.blockHeight = asSafeInt(h, `${path}.block_height`);
    if (hash !== undefined) status.blockHash = asTxid(hash, `${path}.block_hash`);
    if (time !== undefined) status.blockTime = asSafeInt(time, `${path}.block_time`);
  }
  return status;
}

export function parseUtxo(v: JsonValue, path: string): Utxo {
  const o = asObject(v, path);
  return {
    txid: asTxid(o.txid, `${path}.txid`),
    vout: asSafeInt(o.vout, `${path}.vout`),
    valueKoinu: asKoinu(o.value, `${path}.value`),
    status: parseStatus(o.status, `${path}.status`),
  };
}

function parseOutputFields(out: JsonObject, p: string): TxPrevout {
  const result: TxPrevout = { valueKoinu: asKoinu(out.value, `${p}.value`) };
  const addr = opt(out, 'scriptpubkey_address');
  if (addr !== undefined) result.address = asString(addr, `${p}.scriptpubkey_address`, 128);
  const spk = opt(out, 'scriptpubkey');
  if (spk !== undefined) result.scriptPubKeyHex = asHex(spk, `${p}.scriptpubkey`, 20_000);
  return result;
}

function parseInput(v: JsonValue, path: string): TxInput {
  const o = asObject(v, path);
  const txid = asTxid(o.txid, `${path}.txid`);
  const vout = asSafeInt(o.vout, `${path}.vout`);
  if (vout > U32_MAX) return bad(`${path}.vout`, 'an output index of at most 4294967295');
  const nullOutpoint = txid === NULL_TXID && vout === U32_MAX;
  const flag = opt(o, 'is_coinbase');
  const coinbase = flag === undefined ? nullOutpoint : asBool(flag, `${path}.is_coinbase`);
  // A coinbase input is exactly the null outpoint (what electrs-doge computes); anything else is a lying or broken server.
  if (coinbase !== nullOutpoint) return bad(`${path}.is_coinbase`, 'consistent with the previous outpoint (coinbase means txid of zeros and vout 4294967295)');
  const input: TxInput = { txid, vout, coinbase };
  const seq = opt(o, 'sequence');
  if (seq !== undefined) {
    input.sequence = asSafeInt(seq, `${path}.sequence`);
    if (input.sequence > U32_MAX) return bad(`${path}.sequence`, 'at most 4294967295');
  }
  const prevout = opt(o, 'prevout');
  if (prevout !== undefined) {
    if (coinbase) return bad(`${path}.prevout`, 'absent for a coinbase input');
    input.prevout = parseOutputFields(asObject(prevout, `${path}.prevout`), `${path}.prevout`);
  }
  return input;
}

/**
 * `requireInputs`: a missing `vin` is an error (strict, what electrs-doge always sends). Otherwise a
 * missing `vin` leaves `inputs` undefined (tolerated for non-electrs servers); a
 * `vin` that is present is always fully validated.
 */
export function parseTransaction(v: JsonValue, path: string, requireInputs = false): Transaction {
  const o = asObject(v, path);
  const vout = asArray(o.vout, `${path}.vout`);
  if (vout.length > MAX_IO) return bad(`${path}.vout`, 'a plausible number of outputs');
  const outputs: TxOutput[] = vout.map((item, index) => {
    const p = `${path}.vout[${index}]`;
    return { index, ...parseOutputFields(asObject(item, p), p) };
  });
  const rawVin = opt(o, 'vin');
  if (rawVin === undefined && requireInputs) return bad(`${path}.vin`, 'an array of inputs');
  let inputs: TxInput[] | undefined;
  if (rawVin !== undefined) {
    const vin = asArray(rawVin, `${path}.vin`);
    if (vin.length === 0 || vin.length > MAX_IO) return bad(`${path}.vin`, 'a non-empty, plausible list of inputs');
    inputs = vin.map((item, i) => parseInput(item, `${path}.vin[${i}]`));
  }
  const tx: Transaction = { txid: asTxid(o.txid, `${path}.txid`), outputs, ...(inputs ? { inputs } : {}), status: parseStatus(o.status, `${path}.status`) };
  const fee = opt(o, 'fee');
  if (fee !== undefined) {
    tx.feeKoinu = asKoinu(fee, `${path}.fee`);
    // When every input has its previous output, the fee must equal inputs minus outputs (electrs-doge computes it that way).
    if (inputs && !inputs.some((i) => i.coinbase) && inputs.every((i) => i.prevout !== undefined)) {
      let totalIn = 0n;
      for (const i of inputs as TxInput[]) totalIn += (i.prevout as TxPrevout).valueKoinu;
      let totalOut = 0n;
      for (const out of outputs) totalOut += out.valueKoinu;
      if (totalIn - totalOut !== tx.feeKoinu) return bad(`${path}.fee`, 'equal to the inputs minus the outputs');
    }
  }
  return tx;
}
