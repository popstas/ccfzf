// Preload (NODE_OPTIONS=--import) для тестов session close: гонка «процесс вышел между проверкой и сигналом».
// Сигнал KILL_ESRCH_SIGNAL (SIGTERM, SIGINT или SIGKILL) по-настоящему убивает процесс, а вызов бросает ESRCH,
// как если бы процесс успел выйти сам. Остальные сигналы (и проверка 0) - как обычно.
const real = process.kill.bind(process);
const sig = process.env.KILL_ESRCH_SIGNAL;
process.kill = (pid, signal) => {
  if (signal === sig) {
    real(pid, 'SIGKILL');
    const e = new Error(`kill ESRCH`);
    e.code = 'ESRCH';
    e.errno = -3;
    e.syscall = 'kill';
    throw e;
  }
  return real(pid, signal);
};
