import {
  Lease,
  LeaseState,
  Stream,
  StreamState
} from '../src/codegen/liftedinit/billing/v1/types';
import { GenesisState } from '../src/codegen/liftedinit/billing/v1/genesis';
import { MsgWithdraw } from '../src/codegen/liftedinit/billing/v1/tx';
import {
  QueryStreamsByProviderRequest,
  QueryStreamsByProviderResponse,
  QueryStreamsByTenantRequest,
  QueryStreamsByTenantResponse
} from '../src/codegen/liftedinit/billing/v1/query';
import { QueryClientImpl } from '../src/codegen/liftedinit/billing/v1/query.rpc.Query';
import { LCDQueryClient } from '../src/codegen/liftedinit/billing/v1/query.lcd';
import { BinaryWriter } from '../src/codegen/binary';
import { Timestamp } from '../src/codegen/google/protobuf/timestamp';

// manifest-ledger v2.5.0 settles x/billing per (provider, tenant, denom) stream
// instead of per lease. These tests pin the SDK surface that change added and
// the fields it deprecated.

const PROVIDER_UUID = '019e845b-0000-7000-8000-000000000000';
const TENANT = 'manifest1tenant';
const CURSOR = new Uint8Array([0x01, 0x9e, 0x84, 0x5b, 0xff, 0x00, 0x7a]);

const state: StreamState = {
  rate: '1500',
  lastSettledAt: new Date('2026-12-08T14:21:33.250Z'),
  leaseCount: BigInt(3),
  exhaustedAt: undefined,
  // (denom units x nanoseconds), always below one whole unit.
  remainder: '999999999',
  arrears: '42'
};

// The generated Timestamp amino encoding keeps whole seconds only, for every
// timestamp in the SDK, so the amino round-trips use a state without a
// fractional part.
const wholeSecondState: StreamState = {
  ...state,
  lastSettledAt: new Date('2026-12-08T14:21:33.000Z')
};

const stream: Stream = {
  providerUuid: PROVIDER_UUID,
  tenant: TENANT,
  denom: 'umfx',
  state
};

describe('StreamState', () => {
  it('round-trips through proto encode/decode', () => {
    expect(StreamState.decode(StreamState.encode(state).finish())).toEqual(state);
  });

  it('round-trips an exhausted stream', () => {
    const exhausted: StreamState = {
      ...state,
      exhaustedAt: new Date('2026-12-08T15:00:00.000Z')
    };
    const decoded = StreamState.decode(StreamState.encode(exhausted).finish());
    expect(decoded.exhaustedAt).toEqual(exhausted.exhaustedAt);
  });

  it('leaves exhausted_at off the wire while the stream still accrues', () => {
    // exhausted_at is field 4, wire type 2 => (4<<3)|2 = 0x22. Encode a state
    // whose other length-delimited fields cannot contain that byte.
    const bytes = StreamState.encode(
      StreamState.fromPartial({ lastSettledAt: new Date(0) })
    ).finish();
    expect(bytes.includes(0x22)).toBe(false);
    expect(StreamState.decode(bytes).exhaustedAt).toBeUndefined();
  });

  it('emits rate at field 1 and arrears at field 6', () => {
    const writer = BinaryWriter.create();
    writer.uint32(10).string('1500'); // rate (field 1)
    writer.uint32(50).string('42'); // arrears (field 6)
    const decoded = StreamState.decode(writer.finish());
    expect(decoded.rate).toBe('1500');
    expect(decoded.arrears).toBe('42');
  });

  it('round-trips through fromAmino/toAmino with string-encoded lease_count', () => {
    const amino = StreamState.toAmino(wholeSecondState);
    expect(amino.lease_count).toBe('3');
    expect(amino.rate).toBe('1500');
    expect(amino.remainder).toBe('999999999');
    expect(amino.arrears).toBe('42');
    expect(amino.exhausted_at).toBeUndefined();
    expect(StreamState.fromAmino(amino)).toEqual(wholeSecondState);
  });
});

describe('Stream', () => {
  it('exposes the expected typeUrl', () => {
    expect(Stream.typeUrl).toBe('/liftedinit.billing.v1.Stream');
    expect(StreamState.typeUrl).toBe('/liftedinit.billing.v1.StreamState');
  });

  it('round-trips key and state through proto encode/decode', () => {
    expect(Stream.decode(Stream.encode(stream).finish())).toEqual(stream);
  });

  it('round-trips through fromAmino/toAmino', () => {
    const wholeSecondStream: Stream = { ...stream, state: wholeSecondState };
    const amino = Stream.toAmino(wholeSecondStream);
    expect(amino.provider_uuid).toBe(PROVIDER_UUID);
    expect(amino.tenant).toBe(TENANT);
    expect(amino.denom).toBe('umfx');
    expect(Stream.fromAmino(amino)).toEqual(wholeSecondStream);
  });

  it('decodes the key at fields 1-3 and the state at field 4', () => {
    const writer = BinaryWriter.create();
    writer.uint32(10).string(PROVIDER_UUID); // provider_uuid (field 1)
    writer.uint32(18).string(TENANT); // tenant (field 2)
    writer.uint32(26).string('umfx'); // denom (field 3)
    StreamState.encode(state, writer.uint32(34).fork()).ldelim(); // state (field 4)
    expect(Stream.decode(writer.finish())).toEqual(stream);
  });
});

describe('Query/StreamsByProvider', () => {
  it('round-trips the request through proto encode/decode', () => {
    const req = QueryStreamsByProviderRequest.fromPartial({
      providerUuid: PROVIDER_UUID,
      pagination: { key: CURSOR, limit: BigInt(100) }
    });
    const decoded = QueryStreamsByProviderRequest.decode(
      QueryStreamsByProviderRequest.encode(req).finish()
    );
    expect(decoded.providerUuid).toBe(PROVIDER_UUID);
    expect(decoded.pagination?.key).toEqual(CURSOR);
    expect(decoded.pagination?.limit).toBe(BigInt(100));
  });

  it('round-trips the response through proto encode/decode', () => {
    const resp = QueryStreamsByProviderResponse.fromPartial({
      streams: [stream],
      pagination: { nextKey: CURSOR, total: BigInt(0) }
    });
    const decoded = QueryStreamsByProviderResponse.decode(
      QueryStreamsByProviderResponse.encode(resp).finish()
    );
    expect(decoded.streams).toEqual([stream]);
    expect(decoded.pagination?.nextKey).toEqual(CURSOR);
  });
});

describe('Query/StreamsByTenant', () => {
  it('round-trips the request through proto encode/decode', () => {
    const req = QueryStreamsByTenantRequest.fromPartial({
      tenant: TENANT,
      pagination: { key: CURSOR, limit: BigInt(10) }
    });
    const decoded = QueryStreamsByTenantRequest.decode(
      QueryStreamsByTenantRequest.encode(req).finish()
    );
    expect(decoded.tenant).toBe(TENANT);
    expect(decoded.pagination?.key).toEqual(CURSOR);
  });

  it('round-trips the response through proto encode/decode', () => {
    const resp = QueryStreamsByTenantResponse.fromPartial({ streams: [stream] });
    const decoded = QueryStreamsByTenantResponse.decode(
      QueryStreamsByTenantResponse.encode(resp).finish()
    );
    expect(decoded.streams).toEqual([stream]);
  });
});

describe('stream queries on the generated clients', () => {
  it('routes the RPC client to the billing Query service methods', async () => {
    const calls: Array<{ service: string; method: string; data: Uint8Array }> = [];
    const rpc = {
      request: async (service: string, method: string, data: Uint8Array) => {
        calls.push({ service, method, data });
        const response =
          method === 'StreamsByProvider'
            ? QueryStreamsByProviderResponse.encode(
                QueryStreamsByProviderResponse.fromPartial({ streams: [stream] })
              )
            : QueryStreamsByTenantResponse.encode(
                QueryStreamsByTenantResponse.fromPartial({ streams: [stream] })
              );
        return response.finish();
      }
    };
    const client = new QueryClientImpl(rpc as any);

    const byProvider = await client.streamsByProvider(
      QueryStreamsByProviderRequest.fromPartial({ providerUuid: PROVIDER_UUID })
    );
    const byTenant = await client.streamsByTenant(
      QueryStreamsByTenantRequest.fromPartial({ tenant: TENANT })
    );

    expect(byProvider.streams).toEqual([stream]);
    expect(byTenant.streams).toEqual([stream]);
    expect(calls.map(({ service, method }) => [service, method])).toEqual([
      ['liftedinit.billing.v1.Query', 'StreamsByProvider'],
      ['liftedinit.billing.v1.Query', 'StreamsByTenant']
    ]);
    expect(
      QueryStreamsByProviderRequest.decode(calls[0].data).providerUuid
    ).toBe(PROVIDER_UUID);
    expect(QueryStreamsByTenantRequest.decode(calls[1].data).tenant).toBe(TENANT);
  });

  it('routes the LCD client to the REST paths the chain serves', async () => {
    const requests: Array<{ endpoint: string; options: any }> = [];
    const requestClient = {
      get: async (endpoint: string, options: any) => {
        requests.push({ endpoint, options });
        return { streams: [] };
      }
    };
    const lcd = new LCDQueryClient({ requestClient: requestClient as any });

    await lcd.streamsByProvider(
      QueryStreamsByProviderRequest.fromPartial({
        providerUuid: PROVIDER_UUID,
        pagination: { limit: BigInt(25) }
      })
    );
    await lcd.streamsByTenant(
      QueryStreamsByTenantRequest.fromPartial({ tenant: TENANT })
    );

    expect(requests[0].endpoint).toBe(
      `liftedinit/billing/v1/provider/${PROVIDER_UUID}/streams`
    );
    expect(requests[0].options.params['pagination.limit']).toBe('25');
    expect(requests[1].endpoint).toBe(
      `liftedinit/billing/v1/credit/${TENANT}/streams`
    );
  });
});

describe('GenesisState.streams', () => {
  it('defaults to an empty list', () => {
    expect(GenesisState.fromPartial({}).streams).toEqual([]);
  });

  it('round-trips streams at proto field 5 (wire tag 0x2a)', () => {
    const writer = BinaryWriter.create();
    Stream.encode(stream, writer.uint32(42).fork()).ldelim(); // streams (field 5)
    expect(GenesisState.decode(writer.finish()).streams).toEqual([stream]);

    const genesis = GenesisState.fromPartial({ streams: [stream] });
    expect(
      GenesisState.decode(GenesisState.encode(genesis).finish()).streams
    ).toEqual([stream]);
  });
});

describe('fields deprecated by per-stream settlement', () => {
  const lease: Lease = {
    uuid: 'lease-uuid',
    tenant: TENANT,
    providerUuid: PROVIDER_UUID,
    items: [],
    state: LeaseState.LEASE_STATE_ACTIVE,
    createdAt: new Date(0),
    rejectionReason: '',
    closureReason: '',
    metaHash: new Uint8Array(),
    minLeaseDurationAtCreation: BigInt(3600)
  };

  it('no longer defaults Lease.lastSettledAt, which the chain never sets', () => {
    expect(Lease.fromPartial({}).lastSettledAt).toBeUndefined();
    const decoded = Lease.decode(Lease.encode(lease).finish());
    expect(decoded.lastSettledAt).toBeUndefined();
    expect(Lease.toAmino(decoded).last_settled_at).toBeUndefined();
  });

  it('still decodes last_settled_at from a pre-v2.5.0 lease (field 8)', () => {
    const settledAt = new Date('2026-11-05T20:30:35.000Z');
    const writer = BinaryWriter.create();
    writer.uint32(10).string('lease-uuid'); // uuid (field 1)
    Timestamp.encode(
      Timestamp.fromPartial({
        seconds: BigInt(settledAt.getTime() / 1000),
        nanos: 0
      }),
      writer.uint32(66).fork() // last_settled_at (field 8)
    ).ldelim();
    expect(Lease.decode(writer.finish()).lastSettledAt).toEqual(settledAt);
  });

  it('keeps MsgWithdraw.lease_uuids on the wire at field 2 for older chains', () => {
    // v2.5.0 rejects a non-empty lease_uuids; the field stays encodable so the
    // SDK can still address a chain that has not upgraded yet.
    const bytes = MsgWithdraw.encode(
      MsgWithdraw.fromPartial({ leaseUuids: ['lease-uuid'] })
    ).finish();
    expect(bytes[0]).toBe(0x12);
    expect(MsgWithdraw.decode(bytes).leaseUuids).toEqual(['lease-uuid']);
  });

  it('encodes a stream withdrawal with provider_uuid and no lease_uuids', () => {
    const bytes = MsgWithdraw.encode(
      MsgWithdraw.fromPartial({
        sender: 'manifest1provider',
        providerUuid: PROVIDER_UUID,
        limit: BigInt(100)
      })
    ).finish();
    const decoded = MsgWithdraw.decode(bytes);
    expect(decoded.leaseUuids).toEqual([]);
    expect(decoded.providerUuid).toBe(PROVIDER_UUID);
    expect(decoded.limit).toBe(BigInt(100));
  });
});
