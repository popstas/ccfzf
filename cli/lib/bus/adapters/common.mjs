// Общее для адаптеров (и для тех, кто ждёт так же): без импортов, чтобы его мог взять любой модуль шины без цикла.

// Непустая строка или null.
export const text = (v) => (typeof v === 'string' && v !== '' ? v : null);

// Причины SessionStart, которые знает шина; любое другое значение source - 'unknown'.
export const SOURCES = new Set(['startup', 'resume', 'clear', 'compact']);
export const reasonOf = (source) => (SOURCES.has(source) ? source : 'unknown');

// Паузы между попытками регистрации на SessionStart: попыток на одну больше (10), всего 5 минут пауз.
// Короткие паузы в начале - для таймаута members и временной ошибки чтения /proc (секунды), длинные в конце -
// для нечитаемой записи: её исправляет человек, это минуты. Хук идёт с asyncRewake и сессию не держит,
// блокировок между попытками не держит тоже. Попытка сама может ждать members до 10 с.
// Те же паузы у повтора codex (их передаёт хук).
export const RETRY_PAUSES_MS = [1000, 2000, 4000, 8000, 15000, 30000, 60000, 60000, 120000];

export const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
