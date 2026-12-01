import { getName, value } from './mockCircularTarget';

export function getValue() {
  return value;
}

export function greet() {
  return `hello ${getName()}`;
}

export class ServiceError extends Error {}
