export const OPTIMIZATION_VIEWS = new Set([
  'clusters',
  'optimization-evaluate',
  'optimization-explore',
  'optimization-deploy',
  'optimization-simulate',
  'model-market',
]);

const VIEW_ALIASES = {
  'benchmark-comparison': 'benchmark-browser',
  'manage-benchmarks': 'results-store',
  'optimization-cluster': 'clusters',
};

export function resolveNavigationView(search) {
  const params = new URLSearchParams(search);
  const requestedView = params.get('view') || 'home';
  return VIEW_ALIASES[requestedView] || requestedView;
}

export function buildNavigationSearch(search, view, extraParams = {}) {
  const params = new URLSearchParams(search);
  const resolvedView = VIEW_ALIASES[view] || view;
  params.set('view', resolvedView);

  if (resolvedView === 'submit-benchmarks' && extraParams.intent) {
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