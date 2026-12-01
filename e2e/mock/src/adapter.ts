export class Adapter {
  install(name: string): string {
    return name;
  }
}

const request = Object.assign((path: string) => path, {
  get: (path: string) => path,
});

export class Client {
  declare request: typeof request;
}
Client.prototype.request = request;
