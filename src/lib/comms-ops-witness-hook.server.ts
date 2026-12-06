/**
 * Scheduled Comms source hook. No deployed caller provides a binding. Absent
 * or non-explicit enablement leaves existing responses unchanged; all scope
 * checks precede cursor/provider/publisher calls. Never logs or throws.
 */
import {
  runOpsWitness,
  type WitnessBinding,
  type WitnessGet,
  type WitnessReport,
} from "./comms-ops-witness.server";
export type WitnessHookReport = WitnessReport | { status: "not_bound" };
export async function runWitnessHook(input: {
  binding: WitnessBinding | undefined;
  organizationId: string;
  integrationId: string;
  accountEmail: string | null;
  get: WitnessGet;
  now?: number;
}): Promise<WitnessHookReport | undefined> {
  const { binding } = input;
  if (!binding || binding.enabled !== true) return undefined;
  try {
    const mailbox = (input.accountEmail ?? "").trim().toLowerCase();
    if (
      binding.organizationId !== input.organizationId ||
      binding.integrationId !== input.integrationId ||
      !mailbox ||
      (binding.mailbox ?? "").trim().toLowerCase() !== mailbox
    )
      return { status: "not_bound" };
    return await runOpsWitness({ binding, get: input.get, now: input.now ?? Date.now() });
  } catch {
    return { status: "rejected", reason: "invalid_binding" };
  }
}
