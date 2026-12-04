export function createSmartSettings({ db }) {

  async function getSettings() {
    return (
      await db.get(
        'smartSettings',
        {
          type: 'json'
        }
      )
    ) || {
      excludedCategories: [],
      excludedFeedCategories: []
    };
  }

  async function updateSettings(
    settings
  ) {
    let updated;
    await db.updateMany(['smartSettings'], ({ smartSettings }) => {
      updated = { ...(smartSettings || { excludedCategories: [], excludedFeedCategories: [] }), ...settings };
      return { smartSettings: JSON.stringify(updated) };
    });
    return updated;
  }

  return { getSettings, updateSettings };
}
