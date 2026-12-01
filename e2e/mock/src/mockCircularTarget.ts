import { getValue, ServiceError } from './mockCircularDependency';

export const value = 'target';
export const result = getValue();

export function getName() {
  return 'real';
}

export { state } from './mockOrderState';

export function makeError() {
  return new ServiceError();
}
