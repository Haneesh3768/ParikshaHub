import { createHash } from "node:crypto";
export type AnswerKey = Record<string, { answer: string | string[]; marks: number; dropped?: boolean }>;
export type SubmissionAnswers = Record<string, string | number | null>;
export type ScoreResult = { rawScore: number; maxScore: number; percentage: number; droppedQuestions: string[]; reviewReasons: string[]; provenance: { submissionHash: string; answerKeyHash: string; normalizationVersion: string; scorerVersion: string; changeReason: string } };
const normalize = (value: unknown, version: string): string | null => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (version === "choice-v1") return text.toUpperCase();
  throw new Error(`unsupported normalization version: ${version}`);
};
const stable = (value: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export function scoreSubmission(args: { answers: SubmissionAnswers; answerKey: AnswerKey; normalizationVersion: string; scorerVersion: string; changeReason: string }): ScoreResult {
  const orderedKey = Object.fromEntries(Object.entries(args.answerKey).sort(([a], [b]) => a.localeCompare(b))) as AnswerKey;
  const orderedAnswers = Object.fromEntries(Object.entries(args.answers).sort(([a], [b]) => a.localeCompare(b)));
  const droppedQuestions = Object.entries(orderedKey).filter(([, rule]) => rule.dropped).map(([id]) => id);
  const reviewReasons: string[] = [];
  for (const [question, raw] of Object.entries(args.answers)) {
    if (!(question in orderedKey)) reviewReasons.push(`unknown_question:${question}`);
    else if (raw !== null && typeof raw !== "string" && typeof raw !== "number") reviewReasons.push(`invalid_answer:${question}`);
  }
  let rawScore = 0; let maxScore = 0;
  for (const [question, rule] of Object.entries(orderedKey)) {
    const accepted = Array.isArray(rule.answer) ? rule.answer : [rule.answer];
    if (!accepted.length || accepted.some((answer) => typeof answer !== "string" || !answer.trim()) || !Number.isInteger(rule.marks) || rule.marks < 0) throw new Error(`invalid answer-key rule for ${question}`);
    maxScore += rule.marks;
    if (rule.dropped) { rawScore += rule.marks; continue; }
    const candidateAnswer = normalize(args.answers[question], args.normalizationVersion);
    if (candidateAnswer === null) continue;
    if (accepted.some((answer) => normalize(answer, args.normalizationVersion) === candidateAnswer)) rawScore += rule.marks;
    else rawScore -= 0.25;
  }
  return { rawScore, maxScore, percentage: maxScore === 0 ? 0 : Math.round((rawScore / maxScore) * 10000) / 100, droppedQuestions, reviewReasons: reviewReasons.sort(), provenance: { submissionHash: sha256(stable(orderedAnswers)), answerKeyHash: sha256(stable(orderedKey)), normalizationVersion: args.normalizationVersion, scorerVersion: args.scorerVersion, changeReason: args.changeReason } };
}
