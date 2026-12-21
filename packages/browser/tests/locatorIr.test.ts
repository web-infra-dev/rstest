import { describe, expect, it } from '@rstest/core';
import { getLocatorIr, page } from '../src/client/locator';

describe('browser locator IR', () => {
  it('should expose query-only page entry', () => {
    expect((page as any).click).toBeUndefined();
    expect((page as any).fill).toBeUndefined();

    const locator = page.getByRole('button', { name: 'Submit' });
    expect((getLocatorIr(locator).steps[0] as any).type).toBe('getByRole');
  });

  it('keeps frame queries lazy and scoped to the selected iframe', () => {
    const frame = page.frameLocator('#preview');
    expect(frame).not.toHaveProperty('click');
    expect(frame).not.toHaveProperty('keyboard');
    expect(getLocatorIr(frame.getByText('Ready'))).toEqual(
      getLocatorIr(page.locator('#preview').contentFrame().getByText('Ready')),
    );
    const button = frame.frameLocator('iframe').locator('button');
    expect(getLocatorIr(button).steps).toEqual([
      { type: 'locator', selector: '#preview' },
      { type: 'contentFrame' },
      { type: 'locator', selector: 'iframe' },
      { type: 'contentFrame' },
      { type: 'locator', selector: 'button' },
    ]);
  });

  it('should preserve empty role name in getByRole options', () => {
    const locator = page.getByRole('button', { name: '' });
    const step = getLocatorIr(locator).steps[0] as any;

    expect(step.type).toBe('getByRole');
    expect(step.options.name).toEqual({ type: 'string', value: '' });
  });

  it('should build nested filter({ has }) IR', () => {
    const base = page.locator('section');
    const has = page.locator('h2').filter({ hasText: 'Profile' });
    const out = base.filter({ has });

    expect(getLocatorIr(out).steps.length).toBe(2);
    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.has).toBeDefined();
    expect(step.options.has.steps[0].type).toBe('locator');
    expect(step.options.has.steps[1].type).toBe('filter');
  });

  it('should build and/or IR with nested locators', () => {
    const a = page.locator('button');
    const b = page.getByText('Increment');
    const c = page.getByText('Cancel');

    const out = a.and(b).or(c);
    const steps = getLocatorIr(out).steps;
    expect(steps.length).toBe(3);
    expect((steps[1] as any).type).toBe('and');
    expect((steps[2] as any).type).toBe('or');
    expect((steps[1] as any).locator.steps.length).toBeGreaterThan(0);
    expect((steps[2] as any).locator.steps.length).toBeGreaterThan(0);
  });

  it('should allow composing has locator with and/or', () => {
    const has = page
      .getByText('Profile')
      .or(page.getByText('Settings'))
      .and(page.locator('h2'));

    const out = page.locator('section').filter({ has });
    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.has).toBeDefined();
    const hasSteps = step.options.has.steps as any[];
    expect(hasSteps.some((s) => s.type === 'or')).toBe(true);
    expect(hasSteps.some((s) => s.type === 'and')).toBe(true);
  });

  it('should build filter({ hasNot }) IR', () => {
    const base = page.locator('section');
    const hasNot = page.locator('h2').filter({ hasText: 'Draft' });
    const out = base.filter({ hasNot });

    expect(getLocatorIr(out).steps.length).toBe(2);
    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.hasNot).toBeDefined();
    expect(step.options.hasNot.steps[0].type).toBe('locator');
    expect(step.options.hasNot.steps[1].type).toBe('filter');
  });

  it('should build filter({ hasNotText }) IR', () => {
    const out = page.locator('li').filter({ hasNotText: 'archived' });

    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.hasNotText).toEqual({
      type: 'string',
      value: 'archived',
    });
  });

  it('should build filter with both has and hasNot', () => {
    const has = page.getByText('Active');
    const hasNot = page.getByText('Disabled');
    const out = page
      .locator('div')
      .filter({ has, hasNot, hasText: 'Item', hasNotText: /draft/i });

    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.has).toBeDefined();
    expect(step.options.hasNot).toBeDefined();
    expect(step.options.hasText).toEqual({ type: 'string', value: 'Item' });
    expect(step.options.hasNotText).toEqual({
      type: 'regexp',
      source: 'draft',
      flags: 'i',
    });
  });

  it('should build filter({ visible }) and preserve empty text filters', () => {
    const out = page
      .locator('li')
      .filter({ visible: true, hasText: '', hasNotText: '' });

    const step: any = getLocatorIr(out).steps[1];
    expect(step.type).toBe('filter');
    expect(step.options.visible).toBe(true);
    expect(step.options.hasText).toEqual({ type: 'string', value: '' });
    expect(step.options.hasNotText).toEqual({ type: 'string', value: '' });
  });

  it('should build locator(selector, options) IR with nested filter options', () => {
    const badge = page.getByText('New');
    const out = page.locator('article', {
      hasText: 'Release',
      hasNotText: /beta/i,
      has: badge,
      hasNot: page.locator('.archived'),
    });

    const step: any = getLocatorIr(out).steps[0];
    expect(step.type).toBe('locator');
    expect(step.selector).toBe('article');
    expect(step.options.hasText).toEqual({ type: 'string', value: 'Release' });
    expect(step.options.hasNotText).toEqual({
      type: 'regexp',
      source: 'beta',
      flags: 'i',
    });
    expect(step.options.has).toEqual(getLocatorIr(badge));
    expect(step.options.hasNot.steps[0]).toEqual({
      type: 'locator',
      selector: '.archived',
    });
  });
});
