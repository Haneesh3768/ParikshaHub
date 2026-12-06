import test from "node:test";
import assert from "node:assert/strict";
import { scoreSubmission, type AnswerKey } from "./scoring-domain.js";
const answers = { q1: " B ", q2: "B", q3: "C" };
const v1: AnswerKey = { q1: { answer: "A", marks: 1 }, q2: { answer: "B", marks: 1 }, q3: { answer: "C", marks: 2 } };
const v2: AnswerKey = { q1: { answer: "B", marks: 1 }, q2: { answer: "B", marks: 1 }, q3: { answer: "C", marks: 2, dropped: true } };
test("key corrections and dropped questions create a reproducible score revision", () => {
  const oldScore = scoreSubmission({ answers, answerKey: v1, normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "initial key" });
  const corrected = scoreSubmission({ answers, answerKey: v2, normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "corrected q1 and dropped q3" });
  const replay = scoreSubmission({ answers: { q3: "C", q1: " B ", q2: "B" }, answerKey: { q3: { answer: "C", marks: 2, dropped: true }, q2: { answer: "B", marks: 1 }, q1: { answer: "B", marks: 1 } }, normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "corrected q1 and dropped q3" });
  assert.equal(oldScore.rawScore, 2.75); assert.equal(oldScore.maxScore, 4); assert.equal(corrected.rawScore, 4); assert.equal(corrected.maxScore, 4); assert.equal(corrected.percentage, 100); assert.deepEqual(corrected.droppedQuestions, ["q3"]); assert.deepEqual(corrected, replay); assert.notEqual(corrected.provenance.answerKeyHash, oldScore.provenance.answerKeyHash);
});
test("a dropped question awards its mark to every candidate and multiple answers are accepted", () => {
  const result = scoreSubmission({ answers: { q1: "C", q2: "B" }, answerKey: { q1: { answer: ["A", "C"], marks: 1 }, q2: { answer: "A", marks: 1, dropped: true } }, normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "multi-answer and dropped-question check" });
  assert.equal(result.rawScore, 2); assert.equal(result.maxScore, 2); assert.equal(result.percentage, 100);
});
test("unknown submission questions are sent to manual review", () => {
  const result = scoreSubmission({ answers: { q1: "A", q9: "C" }, answerKey: { q1: { answer: "A", marks: 1 } }, normalizationVersion: "choice-v1", scorerVersion: "scorer-1", changeReason: "initial key" });
  assert.deepEqual(result.reviewReasons, ["unknown_question:q9"]);
});
test("unsupported normalization versions fail explicitly", () => {
  assert.throws(() => scoreSubmission({ answers, answerKey: v1, normalizationVersion: "unknown", scorerVersion: "scorer-1", changeReason: "reason" }), /unsupported normalization/);
});
