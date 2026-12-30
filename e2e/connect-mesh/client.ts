import { mountClient } from '../../extensions/connect/client/mesh/session';
import { channel } from './endpoint';

mountClient(channel, true);
