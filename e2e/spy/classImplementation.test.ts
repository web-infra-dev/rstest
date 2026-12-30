import { describe, expect, it, rs } from '@rstest/core';

class Client {
  status = 'idle';
  constructor(readonly url: string) {}
  connect() {
    return `client ${this.url}`;
  }
}

class FakeClient {
  status = 'fake';
  constructor(readonly url: string) {}
  connect() {
    return `fake ${this.url}`;
  }
}

describe('class implementations called with new', () => {
  it('constructs the class passed to rs.fn', () => {
    const MockClient = rs.fn(Client);
    const client = new MockClient('/a');

    expect(client.status).toBe('idle');
    expect(client.connect()).toBe('client /a');
    expect(client).toBeInstanceOf(MockClient);
    expect(client).toBeInstanceOf(Client);

    expect(MockClient).toHaveBeenCalledWith('/a');
    expect(MockClient.mock.instances[0]).toBe(client);
    expect(MockClient.mock.contexts[0]).toBe(client);
    expect(MockClient.mock.results[0]?.value).toBe(client);
  });

  it('keeps the original class behind rs.spyOn until it is overridden', () => {
    const api = { Client };
    const spy = rs.spyOn(api, 'Client');
    expect(new api.Client('/a').connect()).toBe('client /a');

    spy.mockImplementation(FakeClient);
    const fake = new api.Client('/b');
    expect(fake.connect()).toBe('fake /b');
    expect(fake).toBeInstanceOf(api.Client);

    spy.mockReset();
    expect(new api.Client('/c').connect()).toBe('client /c');

    spy.mockRestore();
    expect(api.Client).toBe(Client);
    expect(new Client('/d').connect()).toBe('client /d');
  });

  it('uses a class for one call or for the duration of a callback', () => {
    const MockClient = rs.fn(function (this: { status: string }) {
      this.status = 'function';
    } as (url: string) => any);

    MockClient.mockImplementationOnce(Client);
    expect(new MockClient('/a').connect()).toBe('client /a');

    MockClient.withImplementation(FakeClient, () => {
      expect(new MockClient('/b').connect()).toBe('fake /b');
    });

    const instance = new MockClient('/c');
    expect(instance.status).toBe('function');
    expect(instance).not.toHaveProperty('connect');
    expect(instance).not.toBeInstanceOf(FakeClient);
  });

  it('supports subclasses of a mocked class', () => {
    const MockClient = rs.fn(Client).mockImplementation(FakeClient);
    class RetryClient extends MockClient {
      override connect() {
        return `retry ${super.connect()}`;
      }
    }
    const client = new RetryClient('/a');

    expect(client.connect()).toBe('retry fake /a');
    expect(client).toBeInstanceOf(RetryClient);
    expect(MockClient.mock.instances[0]).toBe(client);
  });

  it('does not change a subclass when the mock itself is constructed', () => {
    const MockClient = rs.fn(Client).mockImplementation(FakeClient);
    class RetryClient extends MockClient {
      override connect() {
        return `retry ${super.connect()}`;
      }
    }
    const client = new RetryClient('/a');
    new MockClient('/b');
    MockClient.mockReset();
    new MockClient('/c');

    expect(client.connect()).toBe('retry fake /a');
    expect(client).toBeInstanceOf(MockClient);
    expect(new RetryClient('/d').connect()).toBe('retry client /d');
  });

  it('does not run a custom Symbol.hasInstance while constructing', () => {
    class Strict {
      status = 'strict';
      static [Symbol.hasInstance](): boolean {
        throw new Error('unexpected instanceof');
      }
    }
    const MockStrict = rs.fn().mockImplementation(Strict);
    const instance = new MockStrict();

    expect(instance.status).toBe('strict');
    expect(instance instanceof MockStrict).toBe(true);
    expect(new (rs.fn(Strict))().status).toBe('strict');
  });

  it('constructs built-in classes', async () => {
    const MockMap = rs.fn(Map);
    expect(new MockMap([['key', 1]]).get('key')).toBe(1);

    const MockPromise = rs.fn(Promise);
    const promise = new MockPromise((resolve) => resolve(1));
    await expect(promise.then((value) => value)).resolves.toBe(1);
    expect(MockPromise).toHaveBeenCalledTimes(1);

    const intl = { ListFormat: Intl.ListFormat };
    rs.spyOn(intl, 'ListFormat');
    expect(new intl.ListFormat('en').format(['a', 'b'])).toBe('a and b');
  });

  it('records an error thrown by the constructor', () => {
    const error = new Error('refused');
    const MockClient = rs.fn(
      class {
        constructor() {
          throw error;
        }
      },
    );

    expect(() => new MockClient()).toThrow(error);
    expect(MockClient.mock.results[0]).toEqual({ type: 'throw', value: error });
  });

  it('does not change existing instances when the implementation changes', () => {
    const MockClient = rs.fn();
    MockClient.mockImplementationOnce(Client).mockImplementationOnce(
      FakeClient,
    );
    const client = new MockClient('/a');
    const fake = new MockClient('/b');
    MockClient.mockReset();
    const empty = new MockClient('/c');

    expect(client.connect()).toBe('client /a');
    expect(client).toBeInstanceOf(Client);
    expect(client).toBeInstanceOf(MockClient);
    expect(fake.connect()).toBe('fake /b');
    expect(empty).not.toHaveProperty('connect');
  });

  it('replaces an automocked class and keeps its other methods mocked', () => {
    class Database extends Client {
      close() {
        return 'closed';
      }
    }
    const { Database: MockDatabase } = rs.mockObject({ Database });
    MockDatabase.mockImplementation(
      class extends FakeClient {
        constructor(url: string) {
          super(url);
          rs.mocked((this as unknown as Database).close).mockReturnValue(url);
        }
      } as typeof Database,
    );
    const first = new MockDatabase('/a');
    const second = new MockDatabase('/b');

    expect(first.connect()).toBe('fake /a');
    expect(first.close()).toBe('/a');
    expect(second.close()).toBe('/b');
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(MockDatabase.prototype.close()).toBeUndefined();

    class LocalDatabase extends (MockDatabase as typeof Database) {}
    const local = new LocalDatabase('/c');
    expect(local.connect()).toBe('fake /c');
    expect(local.close()).toBe('/c');
  });

  it('replaces a class whose original methods are spied on', () => {
    const { Client: SpiedClient } = rs.mockObject({ Client }, { spy: true });
    SpiedClient.mockImplementation(FakeClient);

    expect(new SpiedClient('/a').connect()).toBe('fake /a');
    expect(new Client('/a').connect()).toBe('client /a');
  });

  it('does not change a class prototype assigned to the mock', () => {
    const MockClient = rs.fn();
    MockClient.prototype = Client.prototype;
    MockClient.mockImplementation(FakeClient);

    expect(new MockClient('/a').connect()).toBe('fake /a');
    expect(new Client('/a').connect()).toBe('client /a');
    expect(Object.getPrototypeOf(Client.prototype)).toBe(Object.prototype);
  });

  it('accepts another mock as the implementation', () => {
    const inner = rs.fn(Client);
    const outer = rs.fn().mockImplementation(inner);
    const client = new outer('/a');

    expect(client.connect()).toBe('client /a');
    expect(client).toBeInstanceOf(outer);
    expect(inner.mock.instances[0]).toBe(client);
    expect(outer.mock.instances[0]).toBe(client);

    const api = { Client };
    const init = rs.fn(function (this: Client) {
      this.status = 'function';
    } as () => any);
    rs.spyOn(api, 'Client').mockImplementation(init);
    const initialized = new api.Client('/b');
    expect(initialized.status).toBe('function');
    expect(initialized).toBeInstanceOf(Client);
  });

  it('still requires new to call a class', () => {
    const MockClient = rs.fn(Client);
    expect(() =>
      // @ts-expect-error class mocks require new
      MockClient('/a'),
    ).toThrow(TypeError);
  });

  it('uses the object returned by a non-class implementation', () => {
    const client = { url: '/a' };
    expect(new (rs.fn(() => client))()).toBe(client);
    expect(new (rs.fn().mockReturnValue(client))()).toBe(client);
  });
});
