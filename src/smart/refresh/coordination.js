let activeSmartEngineRefreshes = 0;
let smartRefreshGeneration = 0;
const storiesBuilders = new Set();

function beginSmartRefresh() {
    activeSmartEngineRefreshes++;
    smartRefreshGeneration++;
    return Promise.all([...storiesBuilders].map(stop => stop()));
}
function endSmartRefresh() { activeSmartEngineRefreshes = Math.max(0, activeSmartEngineRefreshes - 1); }
function isSmartRefreshActive() { return activeSmartEngineRefreshes > 0; }

function getSmartRefreshGeneration() { return smartRefreshGeneration; }

function registerStoriesBuilder(stop) {
    storiesBuilders.add(stop);
    return () => storiesBuilders.delete(stop);
}

export { beginSmartRefresh, endSmartRefresh, isSmartRefreshActive, getSmartRefreshGeneration, registerStoriesBuilder };
