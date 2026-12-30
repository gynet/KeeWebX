/** DOM and preference helpers shared by Connect clients. No browser-extension APIs. */
export { findLoginInput, getNextFormPasswordInput, isVisible, setInputText } from './form-fill';
export { eligible, targets, assertTargets, fill, type Targets } from './form-targets';
export {
    defaultConnectPreferences, parseConnectPreferences, type ConnectPreferenceStore, type ConnectPreferences
} from './connect-preferences';
