import { increment } from './increment';

export const initialIncrement = increment;
export const result = initialIncrement(1);

export const callIncrement = (value: number) => increment(value);
