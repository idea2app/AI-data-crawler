import {
  apply,
  collect,
  installBrowsers,
  notify,
  prepare,
  reportErrors,
} from './crawl-scheduler.lib.ts';

const manual = process.env.CRAWL_MANUAL === 'true';
const date = process.env.CRAWL_TIME ? new Date(process.env.CRAWL_TIME) : new Date();
if (!Number.isFinite(date.getTime())) throw new Error('Invalid crawl time');
switch (process.argv[2]) {
  case 'browsers':
    await installBrowsers(manual, date);
    break;
  case 'collect':
    await collect(manual, date);
    break;
  case 'apply':
    await apply();
    break;
  case 'prepare':
    await prepare();
    break;
  case 'notify':
    await notify();
    break;
  case 'check':
    await reportErrors();
    break;
  default:
    throw new Error('Expected browsers, collect, apply, prepare, notify, or check');
}
