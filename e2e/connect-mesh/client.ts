import { startCompanion } from '../../extensions/connect/client/mesh/companion';
import { provision, status } from './endpoint';
startCompanion(provision, status);
