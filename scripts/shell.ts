import { quotePowerShell } from 'zx';

export const shellOptions =
  process.platform === 'win32'
    ? {
        shell: 'powershell.exe',
        quote: quotePowerShell,
        prefix: '& ',
        postfix: '; exit $LASTEXITCODE',
      }
    : {};
