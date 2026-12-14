if (process.argv.includes('large')) {
  process.stdout.write('x'.repeat(2_100_000));
} else if (process.argv.includes('fail')) {
  process.exitCode = 1;
} else if (process.argv.includes('multiline')) {
  process.stdout.write('first\nsecond\n');
} else {
  process.stdout.write(
    JSON.stringify({
      args: process.argv.slice(2),
      copilot: process.env.COPILOT_GITHUB_TOKEN,
      github: process.env.GH_TOKEN,
      other: process.env.OPENAI_API_KEY,
    }),
  );
}
