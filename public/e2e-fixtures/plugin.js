const COUNTER_KEY = 'counter';

const plugin = {
  id: 'com.orbit.e2e-fixture',
  name: 'E2E Fixture',
  version: '1.0.0',
  async mount(container, context) {
    const root = document.createElement('div');
    root.dataset.testid = 'fixture-root';

    const value = document.createElement('span');
    value.dataset.testid = 'fixture-value';

    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'fixture-increment';
    button.textContent = 'Increment';

    let count = (await context.storage.get(COUNTER_KEY)) ?? 0;
    value.textContent = String(count);

    button.addEventListener('click', () => {
      count += 1;
      value.textContent = String(count);
      void context.storage.save(COUNTER_KEY, count, '1.0.0').then(() => {
        root.dataset.saved = String(count);
      });
    });

    root.append(value, button);
    container.append(root);
    container.dataset.mounted = 'yes';

    context.styles.attach('[data-testid="fixture-root"] { font-weight: 600; }');
  },
  unmount(container) {
    container.dataset.mounted = 'no';
    container.replaceChildren();
  }
};

export default plugin;
