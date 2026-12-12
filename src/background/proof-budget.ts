// Every amount is in integer millionths of a dollar. Persist the reservation
// before fetch so a tab closing or a worker restart cannot refund a paid call.
export const PROOF_LIMIT=500000;
export const BUDGET_ERROR='The $0.50 proofreading budget for this task has been reached.';
export function proofStorageKey(taskKey:unknown) {
  if(typeof taskKey!=='string'|| !/^[0-9a-f]{64}$/.test(taskKey))throw new Error('Missing proofreading identity.');
  return 'gold.proof.usd.'+taskKey;
}

interface Ledger {
  get(key:string):Promise<Record<string,unknown>>;
  set(items:Record<string,number>):Promise<void>;
}

export async function chargeProof<T extends {usage?:{cost?:number}}>(
  taskKey:string, reserve:number, send:()=>Promise<T>,
  storage:Ledger=chrome.storage.local, locks:Pick<LockManager,'request'>=navigator.locks
):Promise<T> {
  const key=proofStorageKey(taskKey);
  if (!Number.isSafeInteger(reserve)||reserve<=0||reserve>PROOF_LIMIT) throw new Error(BUDGET_ERROR);
  async function change(delta:number) {
    await locks.request(key,async()=>{
      const record=await storage.get(key);
      const old=Object.hasOwn(record,key)?record[key]:0;
      if(typeof old!=='number'|| !Number.isSafeInteger(old)||old<0||old>PROOF_LIMIT||old+delta<0||old+delta>PROOF_LIMIT)
        throw new Error(BUDGET_ERROR);
      await storage.set({[key]:old+delta});
    });
  }
  await change(reserve);
  const result=await send();
  const cost=result.usage?.cost;
  if (typeof cost==='number' && Number.isFinite(cost) && cost>=0) {
    const actual=Math.ceil(cost*1e6);
    if(actual>reserve) {
      // Price contract breached. Fail closed even for further small requests.
      await locks.request(key,()=>storage.set({[key]:PROOF_LIMIT+1}));
      throw new Error(BUDGET_ERROR);
    }
    await change(actual-reserve);
  }
  return result;
}
