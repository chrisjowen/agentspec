// A stand-in CLI for crew/v2 command tests: `node tool.mjs <verb> [args...]`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [verb, ...args] = process.argv.slice(2);
switch (verb) {
  case 'echo': // print the arguments, one per line, exactly as received
    console.log(args.join('\n'));
    break;
  case 'json': // print a JSON value built from key=value pairs
    console.log(JSON.stringify(Object.fromEntries(args.map((a) => a.split('=')))));
    break;
  case 'toon': // print a TOON document, as the axi CLIs do
    console.log('count: 2\ntasks[2]{id,title}:\n  t-1,first task\n  t-2,second task');
    break;
  case 'count': { // bump a counter file and print {"n": <count>}
    const n = (existsSync(args[0]) ? Number(readFileSync(args[0], 'utf8')) : 0) + 1;
    writeFileSync(args[0], String(n));
    console.log(JSON.stringify({ n }));
    break;
  }
  case 'fail': // exit with the given code, after printing to stderr
    console.error(`failing with ${args[0]}`);
    process.exit(Number(args[0]));
    break;
  case 'sleep':
    setTimeout(() => console.log('slept'), Number(args[0]));
    break;
  case 'cwd':
    console.log(process.cwd());
    break;
  case 'env':
    console.log(process.env[args[0]] ?? '');
    break;
  default:
    console.error(`unknown verb ${verb}`);
    process.exit(2);
}
