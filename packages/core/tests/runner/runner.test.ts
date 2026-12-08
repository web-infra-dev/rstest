import {
  traverseUpdateTest,
  traverseUpdateTestRunMode,
  updateTestModes,
} from '../../src/runtime/runner/task';
import type { TestCase, TestSuite } from '../../src/types';

describe('traverseUpdateTest', () => {
  describe('traverseUpdateTestRunMode', () => {
    it('should set the suite to run when some tests are run', () => {
      const testA = {
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [
          {
            name: 'test-1',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-2',
            type: 'case',
            runMode: 'skip',
          },
        ],
      };

      traverseUpdateTestRunMode(testA as TestSuite, 'run', false);

      expect(testA.runMode).toBe('run');
      expect((testA as TestSuite).hasRunnableTests).toBe(true);
    });

    it('should set the suite to skip when all tests are skip', () => {
      const testA = {
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [
          {
            name: 'test-1',
            type: 'case',
            runMode: 'skip',
          },
        ],
      };

      traverseUpdateTestRunMode(testA as TestSuite, 'run', false);

      expect(testA.runMode).toBe('skip');
      expect((testA as TestSuite).hasRunnableTests).toBe(false);
    });

    it('should update nested test suite run mode correctly', () => {
      const testA = {
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [
          {
            name: 'test-1',
            type: 'case',
            runMode: 'skip',
          },
          {
            name: 'test-1',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-2',
            type: 'suite',
            runMode: 'run',
            tests: [
              {
                name: 'test-2-1',
                type: 'case',
                runMode: 'skip',
              },
            ],
          },
        ],
      };

      traverseUpdateTestRunMode(testA as TestSuite, 'run', false);

      expect(testA.runMode).toBe('run');
      expect(testA.tests[2]?.runMode).toBe('skip');
    });

    it('should track runnable tests without changing empty suite run modes', () => {
      const emptySuite: TestSuite = {
        testId: 'empty',
        testPath: '/test',
        project: 'test',
        name: 'empty',
        runMode: 'run',
        type: 'suite',
        tests: [],
      };
      const testA: TestSuite = {
        testId: 'testA',
        testPath: '/test',
        project: 'test',
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [emptySuite],
      };

      traverseUpdateTestRunMode(testA, 'run', false);

      expect(testA.runMode).toBe('run');
      expect(emptySuite.runMode).toBe('run');
      expect(testA.hasRunnableTests).toBe(false);
      expect(emptySuite.hasRunnableTests).toBe(false);
    });
  });

  describe('updateTestMode with only', () => {
    it('should update test run mode correctly when has only test case', () => {
      const tests: [TestSuite, TestCase] = [
        {
          name: 'testA',
          runMode: 'run',
          type: 'suite',
          tests: [
            {
              name: 'test-0',
              type: 'case',
              runMode: 'only',
            },
            {
              name: 'test-1',
              type: 'case',
              runMode: 'run',
            },
            {
              name: 'test-2',
              type: 'suite',
              runMode: 'run',
              tests: [
                {
                  name: 'test-2-1',
                  type: 'case',
                  runMode: 'run',
                },
                {
                  name: 'test-2-2',
                  type: 'case',
                  runMode: 'only',
                },
              ],
            },
            {
              name: 'test-4',
              type: 'suite',
              runMode: 'run',
              tests: [
                {
                  name: 'test-4-1',
                  type: 'case',
                  runMode: 'run',
                },
              ],
            },
          ],
        } as TestSuite,
        {
          name: 'testB',
          runMode: 'run',
          type: 'case',
        } as TestCase,
      ];

      updateTestModes(tests);

      expect(tests[0].runMode).toBe('run');
      expect(tests[0].tests[0]?.runMode).toBe('only');
      expect(tests[0].tests[1]?.runMode).toBe('skip');
      expect(tests[0].tests[2]?.runMode).toBe('run');
      expect((tests[0].tests[2] as TestSuite).tests[0]?.runMode).toBe('skip');
      expect((tests[0].tests[2] as TestSuite).tests[1]?.runMode).toBe('only');
      expect(tests[0].tests[3]?.runMode).toBe('skip');
      expect(tests[1].runMode).toBe('skip');
    });

    it('should update test run mode correctly when has only test suite', () => {
      const tests: [TestSuite, TestCase] = [
        {
          name: 'testA',
          runMode: 'only',
          type: 'suite',
          tests: [
            {
              name: 'test-0',
              type: 'case',
              runMode: 'run',
            },
            {
              name: 'test-1',
              type: 'suite',
              runMode: 'run',
              tests: [
                {
                  name: 'test-1-1',
                  type: 'case',
                  runMode: 'run',
                },
              ],
            },
            {
              name: 'test-2',
              type: 'suite',
              runMode: 'only',
              tests: [
                {
                  name: 'test-2-1',
                  type: 'case',
                  runMode: 'run',
                },
                {
                  name: 'test-2-2',
                  type: 'case',
                  runMode: 'skip',
                },
                {
                  name: 'test-2-3',
                  type: 'suite',
                  runMode: 'run',
                  tests: [
                    {
                      name: 'test-2-3-1',
                      type: 'case',
                      runMode: 'run',
                    },
                  ],
                },
              ],
            },
          ],
        } as TestSuite,
        {
          name: 'testB',
          runMode: 'run',
          type: 'case',
        } as TestCase,
      ];

      updateTestModes(tests);

      expect(tests[0].runMode).toBe('only');
      expect(tests[0].tests[0]?.runMode).toBe('skip');
      expect(tests[0].tests[1]?.runMode).toBe('skip');
      expect((tests[0].tests[1] as TestSuite).tests[0]?.runMode).toBe('skip');
      expect(tests[0].tests[2]?.runMode).toBe('only');
      expect((tests[0].tests[2] as TestSuite).tests[0]?.runMode).toBe('run');
      expect((tests[0].tests[2] as TestSuite).tests[1]?.runMode).toBe('skip');
      expect((tests[0].tests[2] as TestSuite).tests[2]?.runMode).toBe('run');
      expect(tests[1].runMode).toBe('skip');
    });
  });

  it('updateTestMode with testNamePattern', () => {
    const tests: [TestSuite, TestCase] = [
      {
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [
          {
            name: 'test-0',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-1',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-2',
            type: 'suite',
            runMode: 'run',
            tests: [
              {
                name: 'test-2-1',
                type: 'case',
                runMode: 'run',
              },
              {
                name: 'test-2-2',
                type: 'case',
                runMode: 'run',
              },
            ],
          },
        ],
      } as TestSuite,
      {
        name: 'testB',
        runMode: 'run',
        type: 'case',
      } as TestCase,
    ];

    traverseUpdateTest(tests, /2-1/);
    expect(tests).toMatchInlineSnapshot(`
      [
        {
          "hasRunnableTests": true,
          "name": "testA",
          "parentNames": [],
          "runMode": "run",
          "tests": [
            {
              "name": "test-0",
              "parentNames": [
                "testA",
              ],
              "runMode": "skip",
              "type": "case",
            },
            {
              "name": "test-1",
              "parentNames": [
                "testA",
              ],
              "runMode": "skip",
              "type": "case",
            },
            {
              "hasRunnableTests": true,
              "name": "test-2",
              "parentNames": [
                "testA",
              ],
              "runMode": "run",
              "tests": [
                {
                  "name": "test-2-1",
                  "parentNames": [
                    "testA",
                    "test-2",
                  ],
                  "runMode": "run",
                  "type": "case",
                },
                {
                  "name": "test-2-2",
                  "parentNames": [
                    "testA",
                    "test-2",
                  ],
                  "runMode": "skip",
                  "type": "case",
                },
              ],
              "type": "suite",
            },
          ],
          "type": "suite",
        },
        {
          "name": "testB",
          "parentNames": [],
          "runMode": "skip",
          "type": "case",
        },
      ]
    `);
  });

  it('updateTestMode with string and global regex patterns', () => {
    const createTests = (): [TestSuite, TestCase] => [
      {
        name: 'testA',
        runMode: 'run',
        type: 'suite',
        tests: [
          {
            name: 'test-0',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-1',
            type: 'case',
            runMode: 'run',
          },
          {
            name: 'test-2',
            type: 'suite',
            runMode: 'run',
            tests: [
              {
                name: 'test-2-1',
                type: 'case',
                runMode: 'run',
              },
              {
                name: 'test-2-2',
                type: 'case',
                runMode: 'run',
              },
            ],
          },
        ],
      } as TestSuite,
      {
        name: 'testB',
        runMode: 'run',
        type: 'case',
      } as TestCase,
    ];

    const stringPatternTests = createTests();
    traverseUpdateTest(stringPatternTests, '2-1');

    expect(stringPatternTests[0].tests[0]?.runMode).toBe('skip');
    expect(stringPatternTests[0].tests[1]?.runMode).toBe('skip');
    expect(
      (stringPatternTests[0].tests[2] as TestSuite).tests[0]?.runMode,
    ).toBe('run');
    expect(
      (stringPatternTests[0].tests[2] as TestSuite).tests[1]?.runMode,
    ).toBe('skip');
    expect(stringPatternTests[1].runMode).toBe('skip');

    const globalRegexTests = createTests();
    traverseUpdateTest(globalRegexTests, /2-1/g);

    expect(globalRegexTests).toEqual(stringPatternTests);
  });

  it('ignores .only inside skipped or todo suites while preserving the only marker', () => {
    const skippedSuite = {
      name: 'level A',
      runMode: 'skip',
      type: 'suite',
      tests: [
        {
          name: 'only in skip',
          type: 'case',
          runMode: 'only',
        },
        {
          name: 'nested only suite in skip',
          type: 'suite',
          runMode: 'only',
          tests: [
            {
              name: 'nested child',
              type: 'case',
              runMode: 'run',
            },
          ],
        },
      ],
    } as TestSuite;
    const todoSuite = {
      name: 'level B',
      runMode: 'todo',
      type: 'suite',
      tests: [
        {
          name: 'only in todo',
          type: 'case',
          runMode: 'only',
        },
      ],
    } as TestSuite;
    const activeSuite = {
      name: 'level E',
      runMode: 'run',
      type: 'suite',
      tests: [
        {
          name: 'sibling test',
          type: 'case',
          runMode: 'run',
        },
      ],
    } as TestSuite;

    updateTestModes([skippedSuite, todoSuite, activeSuite]);

    expect(skippedSuite.runMode).toBe('skip');
    expect(skippedSuite.tests[0]?.runMode).toBe('skip');
    expect(skippedSuite.tests[0]?.only).toBe(true);
    expect(skippedSuite.tests[1]?.runMode).toBe('skip');
    expect(skippedSuite.tests[1]?.only).toBe(true);
    expect(todoSuite.runMode).toBe('todo');
    expect(todoSuite.tests[0]?.runMode).toBe('todo');
    expect(todoSuite.tests[0]?.only).toBe(true);
    expect(activeSuite.runMode).toBe('run');
    expect(activeSuite.tests[0]?.runMode).toBe('run');
  });

  it('does not let .only inside a skipped child suite skip siblings of an enclosing describe.only', () => {
    const suite = {
      name: 'outer only',
      runMode: 'only',
      type: 'suite',
      tests: [
        {
          name: 'inner skip',
          runMode: 'skip',
          type: 'suite',
          tests: [
            {
              name: 'inner only',
              type: 'case',
              runMode: 'only',
            },
          ],
        },
        {
          name: 'outer sibling',
          type: 'case',
          runMode: 'run',
        },
      ],
    } as TestSuite;

    updateTestModes([suite]);

    expect(suite.runMode).toBe('only');
    expect(suite.only).toBe(true);
    expect(suite.tests[0]?.runMode).toBe('skip');
    expect((suite.tests[0] as TestSuite).tests[0]?.only).toBe(true);
    expect(suite.tests[1]?.runMode).toBe('run');
  });

  it('preserves the only marker when testNamePattern filters out a focused test', () => {
    const focusedCase = {
      name: 'focused',
      type: 'case',
      runMode: 'only',
    } as TestCase;
    const otherCase = {
      name: 'other',
      type: 'case',
      runMode: 'run',
    } as TestCase;

    traverseUpdateTest([focusedCase, otherCase], 'other');

    expect(focusedCase.runMode).toBe('skip');
    expect(focusedCase.only).toBe(true);
    expect(otherCase.runMode).toBe('skip');
  });
});
