const fs = require('fs');
const path = require('path');
const { CameraScopeCaptureService, analyseCaptureReport } = require('../lib/camerascope-capture');

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || value == null) throw new Error(`Invalid argument near ${key || '<end>'}`);
    values[key.slice(2)] = value;
  }
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.report) throw new Error('--report is required');
  const root = path.resolve(__dirname, '..');
  const reportPath = path.resolve(args.report);
  const inventoryPath = path.resolve(args.inventory || path.join(root, 'config', 'phone-inventory.json'));
  const rawReport = fs.readFileSync(reportPath, 'utf8').replace(/^\uFEFF/, '');
  const report = JSON.parse(rawReport);
  const inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8').replace(/^\uFEFF/, ''));
  const reportHosts = new Set((report.results || []).map(result => result.host));
  const phones = inventory.filter(phone => phone.enabled !== false && reportHosts.has(phone.ip));
  if (phones.length !== reportHosts.size) {
    const configured = new Set(phones.map(phone => phone.ip));
    const missing = [...reportHosts].filter(host => !configured.has(host));
    throw new Error(`Inventory has no enabled ADB serial for: ${missing.join(', ')}`);
  }
  const config = {
    phones,
    outputRoot: args['output-root'] || 'captures\\multi-phone-splat',
    sessionPrefix: report.prefix || 'multi-phone-splat',
    adbExecutable: args.adb || 'adb'
  };
  const service = new CameraScopeCaptureService({
    root,
    getConfig: () => config,
    log: line => process.stderr.write(`${line}\n`),
    update: () => {},
    stage: () => {}
  });
  const metrics = analyseCaptureReport(report, phones);
  const metadata = service.preserveSession(config, phones, report, rawReport, metrics);
  const transfer = await service.transfer(config, metadata, report);
  process.stdout.write(`${JSON.stringify({ session: metadata.id, report: metadata.preservedReportPath, metrics, ...transfer })}\n`);
}

main().catch(error => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exitCode = 1;
});
