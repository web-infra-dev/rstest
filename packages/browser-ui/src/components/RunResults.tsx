/* cspell:ignore nums */
import type { ScreenshotComparison } from '@rstest/browser/protocol';
import {
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileCode2,
  FolderOpen,
  Monitor,
  RotateCw,
} from 'lucide-react';
import type React from 'react';
import type { TestFileInfo, TestSelection } from '../types';
import {
  openInEditor,
  rerunPattern,
  splitRelativePath,
  toRelativePath,
} from '../utils';
import {
  type CaseInfo,
  type CaseStatus,
  type FileState,
  STATUS_META,
} from '../utils/constants';
import { FailureDetails } from './FailureDetails';
import type { StatusCounts } from './StatusGrid';

const STATUS_TEXT_CLASS: Record<CaseStatus, string> = {
  failed: 'text-(--ds-red-900)',
  passed: 'text-(--ds-green-900)',
  running: 'text-(--ds-amber-900)',
  skipped: 'text-(--muted-foreground)',
  idle: 'text-(--muted-foreground)',
};

const STATUS_PILL_STYLE: Record<
  CaseStatus,
  { backgroundColor: string; borderColor: string; color: string }
> = {
  failed: {
    backgroundColor: 'var(--ds-red-100)',
    borderColor: 'var(--ds-red-300)',
    color: 'var(--ds-red-900)',
  },
  passed: {
    backgroundColor: 'var(--ds-green-100)',
    borderColor: 'var(--ds-green-300)',
    color: 'var(--ds-green-900)',
  },
  running: {
    backgroundColor: 'var(--ds-amber-100)',
    borderColor: 'var(--ds-amber-300)',
    color: 'var(--ds-amber-900)',
  },
  skipped: {
    backgroundColor: 'var(--muted)',
    borderColor: 'var(--border)',
    color: 'var(--muted-foreground)',
  },
  idle: {
    backgroundColor: 'var(--muted)',
    borderColor: 'var(--border)',
    color: 'var(--muted-foreground)',
  },
};

const formatDuration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;

const sumDuration = (cases: readonly CaseInfo[]): number | undefined => {
  let total = 0;
  let hasDuration = false;
  for (const test of cases) {
    if (test.duration !== undefined) {
      total += test.duration;
      hasDuration = true;
    }
  }
  return hasDuration ? total : undefined;
};

type SuiteGroup = {
  key: string;
  title: string;
  cases: CaseInfo[];
};

const groupBySuite = (tests: readonly CaseInfo[]): SuiteGroup[] => {
  const groups = new Map<string, SuiteGroup>();
  for (const test of tests) {
    const title = test.parentNames.join(' › ');
    const key = title || '__root__';
    const existing = groups.get(key);
    if (existing) {
      existing.cases.push(test);
    } else {
      groups.set(key, { key, title, cases: [test] });
    }
  }
  return [...groups.values()];
};

function StatusBadge({ status }: { status: CaseStatus }) {
  return (
    <span
      className="inline-flex h-[22px] items-center gap-1.5 rounded-md border border-solid px-2 text-[11.5px] font-medium capitalize leading-none"
      style={STATUS_PILL_STYLE[status]}
    >
      <span
        className="flex shrink-0 items-center"
        style={{ color: STATUS_META[status].color }}
      >
        {STATUS_META[status].icon}
      </span>
      {status}
    </span>
  );
}

function ActionButton({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-solid border-(--border) bg-(--surface) px-2.5 font-[inherit] text-[12px] font-medium text-(--accents-7) transition-colors hover:bg-(--surface-hover) hover:text-(--foreground)"
    >
      {icon}
      {label}
    </button>
  );
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <div className="mb-2 flex items-center justify-between">
      <h2 className="m-0 text-[11.5px] font-semibold uppercase tracking-wider text-(--muted-foreground)">
        {title}
      </h2>
      <span className="font-mono text-[11px] text-(--muted-foreground) tabular-nums">
        {count}
      </span>
    </div>
  );
}

function CaseResultView({
  file,
  fileRelative,
  selectedCase,
  comparisons,
}: {
  file: string;
  fileRelative: string;
  selectedCase: CaseInfo;
  comparisons?: ReadonlyMap<string, ScreenshotComparison>;
}) {
  const hasFailures =
    selectedCase.status === 'failed' && Boolean(selectedCase.errors?.length);

  return (
    <>
      {hasFailures ? (
        <div className="mt-3 mb-6 flex flex-wrap items-center gap-2 text-[12px] text-(--muted-foreground)">
          <StatusBadge status={selectedCase.status} />
          {selectedCase.duration !== undefined && (
            <span className="inline-flex h-[22px] items-center gap-1 rounded-md border border-solid border-(--border) bg-(--surface) px-2 font-mono text-[11.5px] text-(--accents-6) tabular-nums">
              <Clock3 size={11.5} strokeWidth={2} />
              {formatDuration(selectedCase.duration)}
            </span>
          )}
          {selectedCase.location && (
            <button
              type="button"
              onClick={() =>
                openInEditor(
                  `${file}:${selectedCase.location!.line}:${selectedCase.location!.column}`,
                )
              }
              title="Open in editor"
              className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-md border border-solid border-(--border) bg-(--surface) px-2 font-mono text-[11.5px] text-(--accents-6) transition-colors hover:border-(--accents-3) hover:text-(--foreground)"
            >
              <FileCode2 size={11.5} strokeWidth={2} />
              {fileRelative}:{selectedCase.location.line}
            </button>
          )}
        </div>
      ) : (
        <div className="mt-5" />
      )}

      <FailureDetails
        comparisons={comparisons}
        cases={[selectedCase]}
        selectedCase={selectedCase}
      />

      {!hasFailures && (
        <div className="overflow-hidden rounded-lg border border-solid border-(--border) bg-(--surface)">
          <div className="divide-x-0 divide-y divide-solid divide-(--border) text-[12.5px]">
            <div className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-3 px-4 py-2.5">
              <span className="text-(--muted-foreground)">Status</span>
              <span
                className={`inline-flex items-center gap-1.5 font-medium capitalize ${STATUS_TEXT_CLASS[selectedCase.status]}`}
              >
                <span
                  className="flex shrink-0 items-center"
                  style={{ color: STATUS_META[selectedCase.status].color }}
                >
                  {STATUS_META[selectedCase.status].icon}
                </span>
                {selectedCase.status}
              </span>
            </div>
            {selectedCase.duration !== undefined && (
              <div className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-3 px-4 py-2.5">
                <span className="text-(--muted-foreground)">Duration</span>
                <span className="font-mono text-[12px] text-(--foreground) tabular-nums">
                  {formatDuration(selectedCase.duration)}
                </span>
              </div>
            )}
            {selectedCase.parentNames.length > 0 && (
              <div className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-3 px-4 py-2.5">
                <span className="text-(--muted-foreground)">Suite</span>
                <span className="truncate text-(--foreground)">
                  {selectedCase.parentNames.join(' › ')}
                </span>
              </div>
            )}
            <div className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-3 px-4 py-2.5">
              <span className="text-(--muted-foreground)">File</span>
              <span className="truncate font-mono text-[12px] text-(--foreground)">
                {fileRelative}
                {selectedCase.location ? `:${selectedCase.location.line}` : ''}
              </span>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function FileResultsView({
  file,
  fileState,
  tests,
  comparisons,
  onSelect,
}: {
  file: string;
  fileState?: FileState;
  tests: CaseInfo[];
  comparisons?: ReadonlyMap<string, ScreenshotComparison>;
  onSelect: (selection: TestSelection | null) => void;
}) {
  const duration = sumDuration(tests);
  const suiteGroups = groupBySuite(tests);
  const passed = tests.filter((test) => test.status === 'passed').length;
  const failed = tests.filter((test) => test.status === 'failed').length;
  const skipped = tests.filter((test) => test.status === 'skipped').length;

  return (
    <>
      <div className="mt-3 mb-6 flex flex-wrap items-center gap-2 text-[12px] text-(--muted-foreground)">
        <StatusBadge status={fileState?.status ?? 'idle'} />
        <span className="text-(--accents-6)">
          {tests.length} {tests.length === 1 ? 'test' : 'tests'}
        </span>
        {failed > 0 && passed > 0 && (
          <span className="font-medium text-(--ds-green-900)">
            {passed} passed
          </span>
        )}
        {failed > 0 && (
          <span className="font-medium text-(--ds-red-900)">
            {failed} failed
          </span>
        )}
        {skipped > 0 && (
          <span className="text-(--muted-foreground)">{skipped} skipped</span>
        )}
        {duration !== undefined && (
          <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-(--muted-foreground) tabular-nums">
            <Clock3 size={11.5} strokeWidth={2} />
            {formatDuration(duration)}
          </span>
        )}
      </div>

      <FailureDetails
        comparisons={comparisons}
        fileErrors={fileState?.errors}
        cases={tests}
      />

      <div>
        <SectionHeader title="Tests" count={tests.length} />
        <div className="overflow-hidden rounded-lg border border-solid border-(--border) bg-(--surface)">
          {suiteGroups.length ? (
            suiteGroups.map((group, groupIndex) => (
              <div
                key={group.key}
                className={
                  groupIndex > 0
                    ? 'border-0 border-t border-solid border-(--border)'
                    : ''
                }
              >
                {group.title && (
                  <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-(--border) bg-(--muted) px-3.5 py-1.5 text-[11.5px] font-medium text-(--accents-6)">
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <FolderOpen
                        size={12}
                        strokeWidth={2}
                        className="shrink-0 text-(--muted-foreground)"
                      />
                      <span className="truncate">{group.title}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] text-(--muted-foreground) tabular-nums">
                      {group.cases.length}
                    </span>
                  </div>
                )}
                <div className="divide-x-0 divide-y divide-solid divide-(--border)">
                  {group.cases.map((test) => (
                    <button
                      key={test.id}
                      type="button"
                      data-testid="result-row"
                      onClick={() => onSelect({ file, caseId: test.id })}
                      className="group flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left font-[inherit] text-[12.5px] text-(--foreground) transition-colors hover:bg-(--surface-hover)"
                    >
                      <span
                        className="flex h-4 w-4 shrink-0 items-center justify-center"
                        style={{ color: STATUS_META[test.status].color }}
                      >
                        {STATUS_META[test.status].icon}
                      </span>
                      <span
                        className={`min-w-0 flex-1 wrap-anywhere ${
                          test.status === 'skipped'
                            ? 'text-(--muted-foreground)'
                            : 'font-medium text-(--foreground)'
                        }`}
                      >
                        {test.name}
                      </span>
                      {test.duration !== undefined && (
                        <span className="shrink-0 font-mono text-[11.5px] text-(--muted-foreground) tabular-nums">
                          {formatDuration(test.duration)}
                        </span>
                      )}
                      <span
                        className={`w-[50px] shrink-0 text-right text-[11.5px] font-medium capitalize ${STATUS_TEXT_CLASS[test.status]}`}
                      >
                        {test.status}
                      </span>
                      <ChevronRight
                        size={14}
                        strokeWidth={2}
                        className="shrink-0 text-(--muted-foreground) transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-(--foreground)"
                      />
                    </button>
                  ))}
                </div>
              </div>
            ))
          ) : (
            <p className="m-0 px-3.5 py-4 text-[12.5px] text-(--muted-foreground)">
              No test cases reported
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function RunOverview({
  testFiles,
  rootPath,
  fileStates,
  caseMap,
  counts,
  onSelect,
}: {
  testFiles: TestFileInfo[];
  rootPath: string;
  fileStates: Record<string, FileState>;
  caseMap: Record<string, Record<string, CaseInfo>>;
  counts: StatusCounts;
  onSelect: (selection: TestSelection | null) => void;
}) {
  const allCases = Object.values(caseMap).flatMap((cases) =>
    Object.values(cases),
  );
  const totalDuration = sumDuration(allCases);
  const totalCases =
    counts.passed +
    counts.failed +
    counts.skipped +
    counts.running +
    counts.idle;
  const hasMultipleProjects =
    new Set(testFiles.map((entry) => entry.projectName)).size > 1;

  const passPct = totalCases > 0 ? (counts.passed / totalCases) * 100 : 0;
  const failPct = totalCases > 0 ? (counts.failed / totalCases) * 100 : 0;
  const runPct = totalCases > 0 ? (counts.running / totalCases) * 100 : 0;

  return (
    <>
      <div className="mt-4 mb-6 overflow-hidden rounded-lg border border-solid border-(--border) bg-(--surface)">
        <div className="relative h-[3px] w-full bg-(--muted)">
          {totalCases > 0 && (
            <>
              <div
                className="absolute inset-y-0 left-0 bg-(--ds-green-700) transition-all duration-300"
                style={{ width: `${passPct}%`, zIndex: 3 }}
              />
              <div
                className="absolute inset-y-0 left-0 bg-(--ds-red-800) transition-all duration-300"
                style={{ width: `${passPct + failPct}%`, zIndex: 2 }}
              />
              <div
                className="absolute inset-y-0 left-0 bg-(--ds-amber-700) transition-all duration-300"
                style={{ width: `${passPct + failPct + runPct}%`, zIndex: 1 }}
              />
            </>
          )}
        </div>
        <div className="grid grid-cols-2 divide-y divide-solid divide-(--border) sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-(--muted-foreground)">
              Files
            </div>
            <div className="mt-1 font-mono text-[18px] font-semibold leading-none text-(--foreground) tabular-nums">
              {testFiles.length}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-(--muted-foreground)">
              Passed
            </div>
            <div
              className={`mt-1 font-mono text-[18px] font-semibold leading-none tabular-nums ${
                counts.passed > 0
                  ? 'text-(--ds-green-900)'
                  : 'text-(--muted-foreground)'
              }`}
            >
              {counts.passed}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-(--muted-foreground)">
              Failed
            </div>
            <div
              className={`mt-1 font-mono text-[18px] font-semibold leading-none tabular-nums ${
                counts.failed > 0
                  ? 'text-(--ds-red-900)'
                  : 'text-(--muted-foreground)'
              }`}
            >
              {counts.failed}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] font-medium text-(--muted-foreground)">
              {counts.skipped > 0 ? 'Skipped / Time' : 'Duration'}
            </div>
            <div className="mt-1 flex items-baseline gap-2 font-mono text-[18px] font-semibold leading-none text-(--foreground) tabular-nums">
              {counts.skipped > 0 && (
                <span className="text-(--muted-foreground)">
                  {counts.skipped}
                </span>
              )}
              <span
                className={
                  counts.skipped > 0
                    ? 'text-[12px] font-normal text-(--muted-foreground)'
                    : ''
                }
              >
                {totalDuration !== undefined
                  ? formatDuration(totalDuration)
                  : '—'}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div>
        <SectionHeader title="Test files" count={testFiles.length} />
        <div className="divide-x-0 divide-y divide-solid divide-(--border) overflow-hidden rounded-lg border border-solid border-(--border) bg-(--surface)">
          {testFiles.length ? (
            testFiles.map(({ testPath, projectName }) => {
              const status = fileStates[testPath]?.status ?? 'idle';
              const fileCases = Object.values(caseMap[testPath] ?? {});
              const passedCount = fileCases.filter(
                (test) => test.status === 'passed',
              ).length;
              const failedCount = fileCases.filter(
                (test) => test.status === 'failed',
              ).length;
              const duration = sumDuration(fileCases);
              const { dir, name } = splitRelativePath(
                toRelativePath(testPath, rootPath),
              );

              return (
                <button
                  key={testPath}
                  type="button"
                  data-testid="result-row"
                  onClick={() => onSelect({ file: testPath })}
                  className="group flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-3.5 py-2.5 text-left font-[inherit] text-[12.5px] text-(--foreground) transition-colors hover:bg-(--surface-hover)"
                >
                  <span
                    className="flex h-4 w-4 shrink-0 items-center justify-center"
                    style={{ color: STATUS_META[status].color }}
                  >
                    {STATUS_META[status].icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
                    {dir && (
                      <span className="text-(--muted-foreground)">{dir}/</span>
                    )}
                    <span className="font-medium text-(--foreground)">
                      {name}
                    </span>
                  </span>
                  {hasMultipleProjects && (
                    <span className="shrink-0 rounded border border-solid border-(--border) bg-(--muted) px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-(--muted-foreground)">
                      {projectName}
                    </span>
                  )}
                  {fileCases.length > 0 && (
                    <span className="shrink-0 font-mono text-[11px] text-(--muted-foreground) tabular-nums">
                      {failedCount > 0
                        ? `${failedCount} failed / ${fileCases.length}`
                        : `${passedCount}/${fileCases.length}`}
                    </span>
                  )}
                  {duration !== undefined && (
                    <span className="w-[54px] shrink-0 text-right font-mono text-[11.5px] text-(--muted-foreground) tabular-nums">
                      {formatDuration(duration)}
                    </span>
                  )}
                  <span
                    className={`w-[50px] shrink-0 text-right text-[11.5px] font-medium capitalize ${STATUS_TEXT_CLASS[status]}`}
                  >
                    {status}
                  </span>
                  <ChevronRight
                    size={14}
                    strokeWidth={2}
                    className="shrink-0 text-(--muted-foreground) transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-(--foreground)"
                  />
                </button>
              );
            })
          ) : (
            <p className="m-0 px-3.5 py-4 text-[12.5px] text-(--muted-foreground)">
              No test files reported
            </p>
          )}
        </div>
      </div>
    </>
  );
}

export function RunResults({
  testFiles,
  rootPath,
  fileStates,
  caseMap,
  counts,
  file,
  selectedCase,
  comparisons,
  onSelect,
  onRerunAll,
  onRerunFile,
  onRerunTestCase,
  onOpenPreview,
}: {
  testFiles: TestFileInfo[];
  rootPath: string;
  fileStates: Record<string, FileState>;
  caseMap: Record<string, Record<string, CaseInfo>>;
  counts: StatusCounts;
  file?: string;
  selectedCase?: CaseInfo;
  comparisons?: ReadonlyMap<string, ScreenshotComparison>;
  onSelect: (selection: TestSelection | null) => void;
  onRerunAll?: () => void;
  onRerunFile?: (file: string) => void;
  onRerunTestCase?: (
    file: string,
    testNamePattern: string,
    caseId?: string,
  ) => void;
  onOpenPreview?: (file?: string) => void;
}) {
  const fileRelative = file ? toRelativePath(file, rootPath) : '';
  const fileParts = splitRelativePath(fileRelative);
  const rerunIcon = <RotateCw size={12} strokeWidth={2} />;

  let rerunAction: React.ReactNode = null;
  if (selectedCase && file && onRerunTestCase) {
    rerunAction = (
      <ActionButton
        icon={rerunIcon}
        label="Re-run"
        onClick={() =>
          onRerunTestCase(
            file,
            rerunPattern(
              [...selectedCase.parentNames, selectedCase.name],
              'case',
            ),
            selectedCase.id,
          )
        }
      />
    );
  } else if (file && onRerunFile) {
    rerunAction = (
      <ActionButton
        icon={rerunIcon}
        label="Re-run file"
        onClick={() => onRerunFile(file)}
      />
    );
  } else if (!file && onRerunAll && testFiles.length > 0) {
    rerunAction = (
      <ActionButton icon={rerunIcon} label="Re-run all" onClick={onRerunAll} />
    );
  }

  return (
    <section
      aria-label="Test results"
      data-testid="run-results"
      className="min-h-0 flex-1 overflow-auto bg-(--background) text-(--foreground)"
    >
      <div className="mx-auto w-full max-w-4xl px-5 py-6 sm:px-8">
        {file && (
          <div className="mb-4 flex items-center gap-1.5 text-[12px] text-(--muted-foreground)">
            <button
              type="button"
              data-testid="results-back"
              onClick={() => onSelect(selectedCase ? { file } : null)}
              className="-ml-1.5 inline-flex cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 font-[inherit] text-[12px] font-medium text-(--muted-foreground) transition-colors hover:bg-(--surface-hover) hover:text-(--foreground)"
            >
              <ChevronLeft size={13} strokeWidth={2} />
              {selectedCase ? 'File results' : 'Run results'}
            </button>
            {selectedCase && (
              <>
                <span className="text-(--accents-4)">/</span>
                <span className="truncate font-mono text-[11.5px] text-(--muted-foreground)">
                  {fileRelative}
                </span>
              </>
            )}
          </div>
        )}

        {selectedCase?.parentNames.length ? (
          <div className="mb-1 text-[12px] font-medium text-(--muted-foreground)">
            {selectedCase.parentNames.join(' › ')}
          </div>
        ) : null}

        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1
            className={`m-0 min-w-0 flex-1 wrap-anywhere text-[20px] leading-snug font-semibold tracking-tight text-(--foreground) ${
              file && !selectedCase ? 'font-mono' : ''
            }`}
          >
            {selectedCase ? (
              selectedCase.name
            ) : file ? (
              <>
                {fileParts.dir && (
                  <span className="font-normal text-(--muted-foreground)">
                    {fileParts.dir}/
                  </span>
                )}
                <span>{fileParts.name}</span>
              </>
            ) : (
              'Run results'
            )}
          </h1>

          <div className="flex shrink-0 items-center gap-1.5">
            {file && onOpenPreview && (
              <ActionButton
                icon={<Monitor size={12} strokeWidth={2} />}
                label="Preview"
                onClick={() => onOpenPreview(file)}
              />
            )}
            {rerunAction}
          </div>
        </div>

        {selectedCase && file ? (
          <CaseResultView
            file={file}
            fileRelative={fileRelative}
            selectedCase={selectedCase}
            comparisons={comparisons}
          />
        ) : file ? (
          <FileResultsView
            file={file}
            fileState={fileStates[file]}
            tests={Object.values(caseMap[file] ?? {})}
            comparisons={comparisons}
            onSelect={onSelect}
          />
        ) : (
          <RunOverview
            testFiles={testFiles}
            rootPath={rootPath}
            fileStates={fileStates}
            caseMap={caseMap}
            counts={counts}
            onSelect={onSelect}
          />
        )}
      </div>
    </section>
  );
}
