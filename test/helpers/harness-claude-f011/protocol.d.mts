export interface FaultProtocolIO {
  nativeSessionId: string;
  emit(record: object): unknown;
  barrier(name: string): Promise<void>;
  hook(): Promise<string>;
  startTool(): Promise<void>;
  waitTool(): Promise<void>;
  fault(name: string): Promise<void>;
}
export function runFaultProtocol(scenario: string, io: FaultProtocolIO): Promise<void>;
