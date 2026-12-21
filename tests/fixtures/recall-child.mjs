import { writeFileSync } from 'node:fs';

process.once('message', ({ args }) => {
  writeFileSync(args.pidPath, String(process.pid));
  if (args.action === 'hang') {
    setInterval(() => {}, 1000);
    return;
  }
  if (args.action === 'fail') process.exit(7);
  if (args.action === 'no-result') process.exit(0);
  if (args.action === 'tool-error') {
    process.send({ content: [{ type: 'text', text: 'fixture error' }], isError: true }, () =>
      process.exit(0)
    );
    return;
  }
  if (args.action === 'malformed') {
    process.send({ broken: true }, () => process.exit(0));
    return;
  }
  process.send({ content: [{ type: 'text', text: 'fixture result' }] }, () => {
    setTimeout(() => process.exit(0), 180);
  });
});
