export const OPTIMIZATION_VIEWS = new Set([
  'optimization-cluster',
  'optimization-observe',
  'optimization-evaluate',
  'optimization-explore',
  'optimization-deploy',
  'optimization-simulate',
]);

const VIEW_ALIASES = {
  'benchmark-comparison': 'benchmark-browser',
  'manage-benchmarks': 'results-store',
};

export function resolveNavigationView(search) {
  const params = new URLSearchParams(search);
  const requestedView = params.get('view') || 'home';
  return VIEW_ALIASES[requestedView] || requestedView;
}

export function buildNavigationSearch(search, view, extraParams = {}) {
  const params = new URLSearchParams(search);
  params.set('view', view);

  if (view === 'submit-benchmarks' && extraParams.intent) {
    params.set('intent', extraParams.intent);
  } else {
    params.delete('intent');
  }

  if (Object.hasOwn(extraParams, 'workload')) {
    if (extraParams.workload) {
      params.set('workload', extraParams.workload);
    } else {
      params.delete('workload');
    }
  }

  return params.toString();
}