import { createHash } from "node:crypto";

export type Applicant = {
  candidateId: string;
  applicationTime: string;
  preferences: string[];
  shiftId: string;
  needsGroundFloor: boolean;
  requiresScribe: boolean;
};
export type Capacity = {
  centerId: string;
  shiftId: string;
  general: number;
  groundOnly: number;
  scribeOnly: number;
  dual: number;
};
export type AllocationInput = { examDate: string; applicants: Applicant[]; capacities: Capacity[] };
export type Assignment = { candidateId: string; centerId: string; shiftId: string; preferenceRank: number; seatClass: "general" | "ground" | "scribe" | "dual" };
export type AllocationResult = { assignments: Assignment[]; unassigned: string[]; inputHash: string };

export function normalizeAllocationInput(input: AllocationInput): AllocationInput {
  const applicants = [...input.applicants].map((a) => ({ ...a, preferences: [...a.preferences] })).sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  const capacities = [...input.capacities].map((c) => ({ ...c })).sort((a, b) => a.centerId.localeCompare(b.centerId) || a.shiftId.localeCompare(b.shiftId));
  const ids = new Set<string>();
  for (const a of applicants) {
    if (!a.candidateId || ids.has(a.candidateId)) throw new Error("candidateId must be present and unique");
    ids.add(a.candidateId);
    if (a.preferences.length !== 3 || new Set(a.preferences).size !== 3) throw new Error(`applicant ${a.candidateId} must have three distinct preferences`);
    if (!Number.isFinite(Date.parse(a.applicationTime))) throw new Error(`applicant ${a.candidateId} has invalid applicationTime`);
  }
  const keys = new Set<string>();
  for (const c of capacities) {
    const key = `${c.centerId}:${c.shiftId}`;
    if (keys.has(key)) throw new Error(`duplicate capacity ${key}`);
    keys.add(key);
    if ([c.general, c.groundOnly, c.scribeOnly, c.dual].some((v) => !Number.isInteger(v) || v < 0)) throw new Error(`capacity ${key} must be nonnegative integers`);
  }
  return { examDate: input.examDate, applicants, capacities };
}
export function hashAllocationInput(input: AllocationInput): string {
  return createHash("sha256").update(JSON.stringify(normalizeAllocationInput(input))).digest("hex");
}
const priority = (a: Applicant, b: Applicant) => (a.needsGroundFloor && a.requiresScribe ? 0 : a.needsGroundFloor || a.requiresScribe ? 1 : 2) - (b.needsGroundFloor && b.requiresScribe ? 0 : b.needsGroundFloor || b.requiresScribe ? 1 : 2) || Date.parse(a.applicationTime) - Date.parse(b.applicationTime) || a.candidateId.localeCompare(b.candidateId);
export function allocateSeats(raw: AllocationInput): AllocationResult {
  const input = normalizeAllocationInput(raw);
  const pools = new Map(input.capacities.map((c) => [`${c.centerId}:${c.shiftId}`, { ...c }]));
  const assignments: Assignment[] = [];
  const assigned = new Set<string>();
  for (let rank = 1; rank <= 3; rank++) {
    for (const a of input.applicants.filter((x) => !assigned.has(x.candidateId)).sort(priority)) {
      const centerId = a.preferences[rank - 1];
      const p = pools.get(`${centerId}:${a.shiftId}`);
      if (!p) continue;
      let seatClass: Assignment["seatClass"] | undefined;
      if (a.needsGroundFloor && a.requiresScribe) { if (p.dual > 0) { p.dual--; seatClass = "dual"; } }
      else if (a.needsGroundFloor) { if (p.groundOnly > 0) { p.groundOnly--; seatClass = "ground"; } else if (p.dual > 0) { p.dual--; seatClass = "dual"; } }
      else if (a.requiresScribe) { if (p.scribeOnly > 0) { p.scribeOnly--; seatClass = "scribe"; } else if (p.dual > 0) { p.dual--; seatClass = "dual"; } }
      else if (p.general > 0) { p.general--; seatClass = "general"; }
      if (seatClass) { assignments.push({ candidateId: a.candidateId, centerId, shiftId: a.shiftId, preferenceRank: rank, seatClass }); assigned.add(a.candidateId); }
    }
  }
  // Recycle unused accessible seats only after constrained candidates have tried all preferences.
  for (const a of input.applicants.filter((x) => !assigned.has(x.candidateId) && !x.needsGroundFloor && !x.requiresScribe).sort(priority)) {
    for (let rank = 1; rank <= 3 && !assigned.has(a.candidateId); rank++) {
      const centerId = a.preferences[rank - 1]; const p = pools.get(`${centerId}:${a.shiftId}`); if (!p) continue;
      const kind: Assignment["seatClass"] | undefined = p.groundOnly > 0 ? "ground" : p.scribeOnly > 0 ? "scribe" : p.dual > 0 ? "dual" : undefined;
      if (kind) { p[kind === "ground" ? "groundOnly" : kind === "scribe" ? "scribeOnly" : "dual"]--; assignments.push({ candidateId: a.candidateId, centerId, shiftId: a.shiftId, preferenceRank: rank, seatClass: kind }); assigned.add(a.candidateId); }
    }
  }
  assignments.sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  return { assignments, unassigned: input.applicants.filter((a) => !assigned.has(a.candidateId)).map((a) => a.candidateId).sort(), inputHash: hashAllocationInput(input) };
}

