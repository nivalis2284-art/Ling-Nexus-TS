import { bootFrontend, showStartupError } from '../frontend-host/boot.js';
import { androidChannel, serviceChannel } from './channel.js';

async function main(): Promise<void> {
  await bootFrontend(androidChannel(serviceChannel()), 'android');
}

void main().catch(showStartupError);
