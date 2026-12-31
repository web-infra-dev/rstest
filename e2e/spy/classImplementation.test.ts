import { describe, expect, it, rs } from '@rstest/core';

class Client {
  constructor(readonly url: string) {}
  connect() {
    return `client ${this.url}`;
  }
}

class FakeClient {
  constructor(readonly url: string) {}
  connect() {
    return `fake ${this.url}`;
  }
}

describe('class implementations called with new', () => {
  it('constructs mocked and spied classes through the runtime API', () => {
    const MockClient = rs.fn(Client);
    const direct = new MockClient('/a');
    expect(direct.connect()).toBe('client /a');
    expect(direct).toBeInstanceOf(MockClient);
    expect(MockClient.mock.instances).toEqual([direct]);

    const api = { Client };
    const spy = rs.spyOn(api, 'Client').mockImplementation(FakeClient);
    const fake = new api.Client('/b');
    expect(fake.connect()).toBe('fake /b');
    expect(fake).toBeInstanceOf(api.Client);

    spy.mockRestore();
    expect(api.Client).toBe(Client);
  });

  it('replaces an auto-mocked class while keeping omitted methods mocked', () => {
    class Database extends Client {
      close() {
        return 'closed';
      }
    }
    const { Database: MockDatabase } = rs.mockObject({ Database });
    MockDatabase.mockImplementation(FakeClient as unknown as typeof Database);

    const instance = new MockDatabase('/a');
    expect(instance.connect()).toBe('fake /a');
    rs.mocked(instance.close).mockReturnValue('mocked');
    expect(instance.close()).toBe('mocked');
  });
});
