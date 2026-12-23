import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCORING_RULE,
  calculateRawScore,
  type AnswerKeyEntry,
  type QuestionOption,
} from '@pariksha/contracts';

describe('contracts — scoring invariants (+1 / -0.25 / 0 / +1 dropped)', () => {
  it('enforces exact default scoring constants', () => {
    expect(DEFAULT_SCORING_RULE.correctMarks).toBe(1);
    expect(DEFAULT_SCORING_RULE.incorrectMarks).toBe(-0.25);
    expect(DEFAULT_SCORING_RULE.blankMarks).toBe(0);
    expect(DEFAULT_SCORING_RULE.droppedQuestionAward).toBe(1);
    expect(DEFAULT_SCORING_RULE.questionsPerShift).toBe(150);
  });

  it('evaluates correct (+1), wrong (-0.25), blank (0), and dropped (+1 to all) deterministically', () => {
    const key: AnswerKeyEntry[] = [
      { questionNumber: 1, correctOption: 'A', isDropped: false },
      { questionNumber: 2, correctOption: 'B', isDropped: false },
      { questionNumber: 3, correctOption: 'C', isDropped: false },
      { questionNumber: 4, correctOption: 'D', isDropped: true },
      { questionNumber: 5, correctOption: 'A', isDropped: true },
    ];

    const responses = new Map<number, QuestionOption | null>([
      [1, 'A'], // +1.00
      [2, 'D'], // -0.25
      [3, null], // 0.00
      [4, 'B'], // wrong option, but dropped -> +1.00
      [5, null], // unattempted, but dropped -> +1.00
    ]);

    const result = calculateRawScore(key, responses);
    expect(result.correctCount).toBe(1);
    expect(result.incorrectCount).toBe(1);
    expect(result.blankCount).toBe(1);
    expect(result.droppedCount).toBe(2);
    expect(result.rawScore).toBe(2.75);
    expect(result.rawScoreFixed).toBe('2.75');
  });

  it('avoids floating-point precision drift across 150 incorrect answers', () => {
    const key: AnswerKeyEntry[] = Array.from({ length: 150 }, (_, idx) => ({
      questionNumber: idx + 1,
      correctOption: 'A',
      isDropped: false,
    }));
    const responses = new Map<number, QuestionOption | null>(
      key.map((entry) => [entry.questionNumber, 'B']),
    );

    const result = calculateRawScore(key, responses);
    expect(result.rawScore).toBe(-37.5);
    expect(result.rawScoreFixed).toBe('-37.50');
  });
});
