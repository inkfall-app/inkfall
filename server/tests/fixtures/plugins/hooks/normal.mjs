import { readFileSync } from 'node:fs';

const { protocol, event, text } = JSON.parse(readFileSync(0, 'utf8'));
const field = event === 'beforeMessage' ? 'contextText' : 'annotationText';
const value = text === 'inspect-env'
  ? JSON.stringify(Object.keys(process.env).map((key) => key.toUpperCase()).sort())
  : 'fixture:' + text;
process.stdout.write(JSON.stringify({ protocol, [field]: value }));
