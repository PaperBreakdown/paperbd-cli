import { Command } from 'commander';
import pc from 'picocolors';
import {
  askPaper,
  getAnalysisStatus,
  getStoredSession,
  getUsage,
  listPapers,
  loginWithBrowser,
  logout,
  startAnalysis,
} from './api.js';
import { enforceSupportedCliVersion, getCurrentVersionSync } from './version-check.js';

export type ParsedCliCommand =
  | { kind: 'help' }
  | { kind: 'login' }
  | { kind: 'status' }
  | { kind: 'logout' }
  | { kind: 'usage' }
  | { kind: 'papers' }
  | { kind: 'ask'; arxivId: string; query: string }
  | { kind: 'analyze'; arxivId: string };

export async function parseAndRunCli(argv: string[]): Promise<ParsedCliCommand | null> {
  if (argv.includes('--version') || argv.includes('-V')) {
    console.log(getCurrentVersionSync());
    return null;
  }

  const program = new Command();
  let parsed: ParsedCliCommand | null = null;

  program
    .name('paperbd')
    .description('PaperBD terminal client')
    .version(getCurrentVersionSync());

  program
    .command('login')
    .description('Authenticate in the browser and store a local token')
    .action(async () => {
      await loginWithBrowser();
      console.log(pc.green('Logged in successfully.'));
      parsed = { kind: 'login' };
    });

  program
    .command('status')
    .description('Show the stored authentication status')
    .action(async () => {
      const session = await getStoredSession();
      if (!session) {
        console.log(pc.yellow('Not logged in.'));
      } else {
        console.log(pc.green('Logged in.'));
        if (session.email) {
          console.log(`Email: ${obfuscateEmail(session.email)}`);
        }
        console.log(`Saved at: ${session.savedAt}`);
      }
      parsed = { kind: 'status' };
    });

  program
    .command('logout')
    .description('Remove the local authentication token')
    .action(async () => {
      await logout();
      console.log(pc.green('Logged out.'));
      parsed = { kind: 'logout' };
    });

  program
    .command('usage')
    .description('Show remaining CLI usage for the authenticated user')
    .action(async () => {
      const usage = await getUsage();
      console.log(`Remaining paper analysis: ${usage.remaining_paper_analysis}`);
      console.log(`Remaining CLI requests: ${usage.remaining_cli_requests}`);
      console.log(`Resets at: ${usage.resets_at}`);
      parsed = { kind: 'usage' };
    });

  program
    .command('papers')
    .description('List papers available to the authenticated user')
    .action(async () => {
      const result = await listPapers();
      if (result.papers.length === 0) {
        console.log(pc.yellow('No available papers found.'));
      } else {
        for (const paper of result.papers) {
          console.log(`${paper.arxiv_id}  ${paper.title}`);
        }
      }
      parsed = { kind: 'papers' };
    });

  program
    .command('ask')
    .description('Ask a question about a paper by arXiv ID')
    .requiredOption('--arxiv <id>', 'The arXiv ID')
    .requiredOption('--query <text>', 'The question to ask')
    .action(async (options) => {
      const result = await askPaper({
        arxivId: options.arxiv,
        query: options.query,
      });

      for (const text of result.texts) {
        console.log(text);
        console.log('\n---\n');
      }

      parsed = {
        kind: 'ask',
        arxivId: options.arxiv,
        query: options.query,
      };
    });

  program
    .command('analyze')
    .description('Analyze a paper by arXiv ID so it can be used with `paperbd ask`')
    .requiredOption('--arxiv <id>', 'The arXiv ID or arxiv.org URL')
    .option('--no-wait', 'Start the analysis and return without waiting for it to finish')
    .action(async (options) => {
      await runAnalyze(options.arxiv, options.wait);
      parsed = { kind: 'analyze', arxivId: options.arxiv };
    });

  if (argv.length <= 2) {
    program.outputHelp();
    return { kind: 'help' };
  }

  if (!argv.includes('--help') && !argv.includes('-h') && !argv.includes('--version') && !argv.includes('-V')) {
    await enforceSupportedCliVersion();
  }

  await program.parseAsync(argv);
  return parsed;
}

function obfuscateEmail(email: string) {
  const [localPart, domain] = email.split('@');
  if (!localPart || !domain) {
    return email;
  }

  if (localPart.length <= 2) {
    return `${localPart[0] ?? '*'}*@${domain}`;
  }

  return `${localPart[0]}${'*'.repeat(localPart.length - 2)}${localPart[localPart.length - 1]}@${domain}`;
}

const ANALYZE_POLL_INTERVAL_MS = 15_000;
const ANALYZE_TIMEOUT_MS = 45 * 60 * 1000;

const STATUS_LABELS: Record<string, string> = {
  REQUESTED: 'Requested',
  PENDING: 'Preparing',
  STARTED: 'Started',
  ENQUEUED: 'Queued',
  PARSING: 'Parsing PDF',
  EMBEDDING: 'Indexing',
};

async function runAnalyze(input: string, wait: boolean) {
  const started = await startAnalysis(input);
  const arxivId = started.arxiv_id;
  const label = started.title ? `${arxivId} (${started.title})` : arxivId;

  if (started.status === 'COMPLETED') {
    console.log(pc.green(`${label} is ready.`));
    printAskHint(arxivId);
    return;
  }

  console.log(
    started.status === 'STARTED'
      ? `Analysis started for ${label}.`
      : `Analysis already in progress for ${label}.`
  );

  if (!wait) {
    console.log(`Check progress with: paperbd analyze --arxiv ${arxivId}`);
    return;
  }

  console.log(pc.dim('This usually takes a few minutes. Press Ctrl+C to stop waiting; the analysis keeps running.'));

  let lastStatus = started.status;
  console.log(`Status: ${STATUS_LABELS[lastStatus] ?? lastStatus}`);

  const deadline = Date.now() + ANALYZE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ANALYZE_POLL_INTERVAL_MS));
    const { status } = await getAnalysisStatus(arxivId);

    if (status === 'COMPLETED') {
      console.log(pc.green(`${label} is ready.`));
      printAskHint(arxivId);
      return;
    }

    if (status === 'FAILED') {
      throw new Error(
        `Analysis of ${arxivId} failed. Run \`paperbd analyze --arxiv ${arxivId}\` to retry.`
      );
    }

    if (status !== lastStatus) {
      lastStatus = status;
      console.log(`Status: ${STATUS_LABELS[status] ?? status}`);
    }
  }

  console.log(
    pc.yellow(
      `Still running after ${ANALYZE_TIMEOUT_MS / 60000} minutes. Check again later with: paperbd analyze --arxiv ${arxivId}`
    )
  );
}

function printAskHint(arxivId: string) {
  console.log(`Ask questions with: paperbd ask --arxiv ${arxivId} --query "<question>"`);
}
