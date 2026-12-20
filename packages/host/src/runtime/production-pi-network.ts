import { EnvHttpProxyAgent, install, setGlobalDispatcher } from 'undici';

/** Configure only the isolated Runner's transport; never inherit project proxy variables. */
export function configureProductionPiNetwork(proxy: string | undefined,
  configure: (options: { httpProxy: string; httpsProxy: string; noProxy: string }) => void = options => {
    setGlobalDispatcher(new EnvHttpProxyAgent(options));
    install();
  }): void {
  if (proxy === undefined) return;
  configure({ httpProxy: proxy, httpsProxy: proxy, noProxy: 'localhost,127.0.0.1,::1' });
}
