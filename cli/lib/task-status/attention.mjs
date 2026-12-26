// Метка «что делать человеку с ответом»: второй вопрос того же запроса к Jev, что и статус. Только по
// просьбе stop-хука (`attention: true`); он ждёт <sid>.attention.json и при `quiet` кончает ход тихо.
export const QUIET_FROM = 0.95;

export const QUESTION = {
  instructions: 'This is the last message an AI coding agent wrote at the end of its turn. {owner} is the human owner. '
    + 'Head and coord are other AI sessions, not humans. What does {owner} have to do with this message?',
  criteria: {
    decide: '{owner} must answer a question, approve something or do something himself.',
    read: 'Nothing to answer, but it brings {owner} a new final result, finding or problem worth reading.',
    nobody: 'Nothing for {owner}: the agent reported to its head session, waits for another session, a build or tests, or repeats old news.',
  },
};

const probability = (n) => typeof n === 'number' && n >= 0 && n <= 1;

// {choice, p: {decide, read, nobody}} | null - null на любой кривой ответ: статус из-за метки не падает.
export function attentionOf(answer) {
  const choice = answer?.choice;
  const all = answer?.probabilities;
  if (!Object.hasOwn(QUESTION.criteria, choice ?? '') || !probability(all?.[choice])) return null;
  return { choice, p: Object.fromEntries(Object.keys(QUESTION.criteria).map((k) => [k, probability(all[k]) ? all[k] : 0])) };
}

export const quietBy = ({ choice, p }) => choice === 'nobody' && p.nobody >= QUIET_FROM;
