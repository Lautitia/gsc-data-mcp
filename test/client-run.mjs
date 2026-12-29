// Standalone consumer: no test harness, Google API implementation or model SDK.
import { connectGsc } from '../src/client.mjs';

const client = await connectGsc();
try {
  const results = [];
  for (const [name, args] of JSON.parse(process.argv[2])) {
    results.push(await client.callTool(name, args));
  }
  process.stdout.write(JSON.stringify(results));
} finally {
  await client.close();
}
