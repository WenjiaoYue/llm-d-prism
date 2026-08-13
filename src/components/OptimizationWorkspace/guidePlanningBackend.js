// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

async function guidePlanningRequest(path, options) {
    const response = await fetch(path, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Guide planning request failed (${response.status})`);
    return payload;
}

export function loadGuideCatalog() {
    return guidePlanningRequest('/api/guide-planning/catalog');
}

export function planGuideDeployment(selection) {
    return guidePlanningRequest('/api/guide-planning/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selection),
    });
}
