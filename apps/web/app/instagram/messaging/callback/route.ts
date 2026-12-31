import {messagingCallback} from '../../../lib/messaging-callback';

export async function GET() {
  return messagingCallback('instagram');
}
