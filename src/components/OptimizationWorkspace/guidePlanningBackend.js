// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import { createResourceLoader } from '../../utils/resourceLoader';

async function guidePlanningRequest(path, options) {
    const response = await fetch(path, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Guide planning request failed (${response.status})`);
    return payload;
}

export const loadGuideCatalog = createResourceLoader(() => guidePlanningRequest('/api/guide-planning/catalog'));

export function planGuideDeployment(selection) {
    return guidePlanningRequest('/api/guide-planning/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selection),
    });
}

// Start the source-only work while the user edits. It performs no deployment or
// cluster changes; plan() consumes the same in-flight/cached source when needed.
export function prepareGuideSource(selection) {
    return guidePlanningRequest('/api/guide-planning/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selection),
    });
}
