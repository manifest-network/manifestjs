import {
  createAminoWallet,
  createProtoWallet,
  initChain,
  POA_GROUP_ADDRESS,
  submitVoteExecGroupProposal,
  test1Mnemonic,
  test2Mnemonic,
  test3Mnemonic,
  waitForNBlocks,
  // @ts-ignore
} from "../src/test_helper";
import { DirectSecp256k1HdWallet, OfflineSigner } from "@cosmjs/proto-signing";
import {
  assertIsDeliverTxSuccess,
  SigningStargateClient,
} from "@cosmjs/stargate";
import path from "path";
import { ConfigContext, useRegistry } from "starshipjs";
import {
  getSigningCosmosClient,
  getSigningLiftedinitClient,
  liftedinit,
} from "../../src/codegen";
import { PageRequest } from "../../src/codegen/cosmos/base/query/v1beta1/pagination";
import { MessageComposer as SkuMessageComposer } from "../../src/codegen/liftedinit/sku/v1/tx.registry";
import { Unit } from "../../src/codegen/liftedinit/sku/v1/types";
import { MessageComposer as BillingMessageComposer } from "../../src/codegen/liftedinit/billing/v1/tx.registry";
import {
  MsgAcknowledgeLeaseResponse,
  MsgCloseLeaseResponse,
  MsgCreateLeaseResponse,
  MsgFundCreditResponse,
  MsgWithdrawResponse,
} from "../../src/codegen/liftedinit/billing/v1/tx";
import {
  LeaseState,
  Stream,
} from "../../src/codegen/liftedinit/billing/v1/types";

const inits = [
  {
    description: "billing streams (proto-signing)",
    createWallets: createProtoWallet,
    amino: false,
  },
  {
    description: "billing streams (amino-signing)",
    createWallets: createAminoWallet,
    amino: true,
  },
];

// One SKU priced per hour so that it accrues exactly 1 umfx per second and unit.
const SKU_PRICE_PER_HOUR = "3600";
const QUANTITY = 2;
const STREAM_RATE = "2";
const CREDIT = "10000000";
const META_HASH = new Uint8Array(32).fill(0xab);

// Known SDK bug (ENG-2269), pinned here so that a fix has to update these tests.
//
// The chain leaves an empty bytes field and an empty repeated field out of the
// amino JSON it verifies a signature against. The generated amino encoders emit
// them (`"meta_hash": ""`, `"key": ""`, `"lease_uuids": []`), so the signed
// document differs and the chain rejects the signature. Under amino signing:
//   - MsgWithdraw can never be signed on v2.5.0: `lease_uuids` must be empty,
//     and so must `key` on the first page.
//   - MsgCreateLease, MsgCreateProvider and MsgCreateSKU only verify with a
//     non-empty `meta_hash`, which is why the flow below always sets one.
// Proto (direct) signing is not affected.
const AMINO_SIGNATURE_REJECTED = /signature verification failed/;

type Fee = { amount: { denom: string; amount: string }[]; gas: string };
type BillingQuery = Awaited<
  ReturnType<typeof liftedinit.ClientFactory.createRPCQueryClient>
>["liftedinit"]["billing"]["v1"];

// Test the billing module against a live chain with both proto and amino signing.
//
// manifest-ledger v2.5.0 settles accrual per (provider, tenant, denom) stream.
// The flow below opens two streams for one provider (one per tenant), reads
// them back, pages a withdrawal across them with the opaque cursor, and closes
// them. The provider and its SKU are created through the POA group, which is
// the sku module authority.
describe.each(inits)("$description", ({ createWallets, amino }) => {
  let providerWallet: OfflineSigner,
    tenant1Wallet: OfflineSigner,
    tenant2Wallet: OfflineSigner,
    providerAddress: string,
    tenant1Address: string,
    tenant2Address: string,
    payoutAddress: string,
    rpcEndpoint: string,
    restEndpoint: string,
    fee: Fee,
    groupClient: SigningStargateClient,
    providerClient: SigningStargateClient,
    tenant1Client: SigningStargateClient,
    tenant2Client: SigningStargateClient,
    billing: BillingQuery,
    providerUuid: string,
    skuUuid: string,
    lease1Uuid: string,
    lease2Uuid: string;
  const denom = "umfx";

  const providerStreams = async (): Promise<Stream[]> =>
    (await billing.streamsByProvider({ providerUuid })).streams;

  const withdrawPage = (key: Uint8Array) =>
    providerClient.signAndBroadcast(
      providerAddress,
      [
        BillingMessageComposer.withTypeUrl.withdraw({
          sender: providerAddress,
          leaseUuids: [],
          providerUuid,
          limit: BigInt(1),
          key,
        }),
      ],
      fee
    );

  const createLease = async (
    client: SigningStargateClient,
    tenant: string,
    metaHash: Uint8Array = META_HASH
  ): Promise<string> => {
    const result = await client.signAndBroadcast(
      tenant,
      [
        BillingMessageComposer.withTypeUrl.createLease({
          tenant,
          items: [{ skuUuid, quantity: BigInt(QUANTITY), serviceName: "web" }],
          metaHash,
        }),
      ],
      fee
    );
    assertIsDeliverTxSuccess(result);
    return MsgCreateLeaseResponse.decode(result.msgResponses[0].value)
      .leaseUuid;
  };

  beforeAll(async () => {
    const configFile = path.join(
      __dirname,
      "..",
      "configs",
      "config.group.local.yaml"
    );
    ConfigContext.setConfigFile(configFile);
    ConfigContext.setRegistry(await useRegistry(configFile));

    const chainData = await initChain("manifest-ledger-beta");
    rpcEndpoint = chainData.rpcEndpoint;
    restEndpoint = chainData.restEndpoint;

    providerWallet = await createWallets(test1Mnemonic, chainData.prefix);
    tenant1Wallet = await createWallets(test2Mnemonic, chainData.prefix);
    tenant2Wallet = await createWallets(test3Mnemonic, chainData.prefix);
    fee = { amount: [{ denom, amount: "100000" }], gas: "550000" };

    providerAddress = (await providerWallet.getAccounts())[0].address;
    tenant1Address = (await tenant1Wallet.getAccounts())[0].address;
    tenant2Address = (await tenant2Wallet.getAccounts())[0].address;

    // A fresh payout address per run: its balance is exactly what the provider
    // was paid, and it identifies the provider created by this run.
    const payoutWallet = await DirectSecp256k1HdWallet.generate(12, {
      prefix: chainData.prefix,
    });
    payoutAddress = (await payoutWallet.getAccounts())[0].address;

    await chainData.creditFromFaucet(providerAddress, denom);
    await chainData.creditFromFaucet(tenant1Address, denom);
    await chainData.creditFromFaucet(tenant2Address, denom);

    // The group messages need the cosmos amino converters and the billing
    // messages the liftedinit ones, so each gets its own signing client.
    groupClient = await getSigningCosmosClient({
      rpcEndpoint,
      signer: providerWallet,
    });
    providerClient = await getSigningLiftedinitClient({
      rpcEndpoint,
      signer: providerWallet,
    });
    tenant1Client = await getSigningLiftedinitClient({
      rpcEndpoint,
      signer: tenant1Wallet,
    });
    tenant2Client = await getSigningLiftedinitClient({
      rpcEndpoint,
      signer: tenant2Wallet,
    });

    const queryClient = await liftedinit.ClientFactory.createRPCQueryClient({
      rpcEndpoint,
    });
    billing = queryClient.liftedinit.billing.v1;
  });

  afterAll(() => {
    for (const client of [
      groupClient,
      providerClient,
      tenant1Client,
      tenant2Client,
    ]) {
      client?.disconnect();
    }
  });

  test("create a provider and a SKU through the POA group", async () => {
    const queryClient = await liftedinit.ClientFactory.createRPCQueryClient({
      rpcEndpoint,
    });
    const sku = queryClient.liftedinit.sku.v1;

    await submitVoteExecGroupProposal(
      providerAddress,
      POA_GROUP_ADDRESS,
      groupClient,
      "create provider",
      "create a billing e2e provider",
      [providerAddress],
      [
        SkuMessageComposer.encoded.createProvider({
          authority: POA_GROUP_ADDRESS,
          address: providerAddress,
          payoutAddress,
          metaHash: META_HASH,
          apiUrl: "https://provider.example.com",
        }),
      ],
      fee
    );

    // Every run leaves its providers behind under the same address, so on a
    // long-lived chain the new one can be past the first page: follow the
    // cursor until the provider with this run's payout address turns up.
    let createdUuid: string | undefined;
    let pageKey = new Uint8Array();
    do {
      const { providers, pagination } = await sku.providerByAddress({
        address: providerAddress,
        activeOnly: true,
        pagination: PageRequest.fromPartial({ key: pageKey }),
      });
      createdUuid = providers.find(
        (provider) => provider.payoutAddress === payoutAddress
      )?.uuid;
      pageKey = pagination?.nextKey ?? new Uint8Array();
    } while (createdUuid === undefined && pageKey.length > 0);
    expect(createdUuid).toBeDefined();
    providerUuid = createdUuid!;

    await submitVoteExecGroupProposal(
      providerAddress,
      POA_GROUP_ADDRESS,
      groupClient,
      "create sku",
      "create a billing e2e SKU",
      [providerAddress],
      [
        SkuMessageComposer.encoded.createSKU({
          authority: POA_GROUP_ADDRESS,
          providerUuid,
          name: "e2e-compute",
          unit: Unit.UNIT_PER_HOUR,
          basePrice: { denom, amount: SKU_PRICE_PER_HOUR },
          metaHash: META_HASH,
        }),
      ],
      fee
    );

    const { skus } = await sku.sKUsByProvider({
      providerUuid,
      activeOnly: true,
    });
    expect(skus.length).toEqual(1);
    expect(skus[0].basePrice).toEqual({ denom, amount: SKU_PRICE_PER_HOUR });
    skuUuid = skus[0].uuid;

    // A new provider has no settlement stream until a lease is acknowledged.
    expect(await providerStreams()).toEqual([]);
  }, 120000);

  test("fund the tenants' credit accounts", async () => {
    for (const [client, tenant] of [
      [tenant1Client, tenant1Address],
      [tenant2Client, tenant2Address],
    ] as const) {
      // The credit account only exists once funded, but its address is derived
      // from the tenant's, so the balance can be read either way.
      const { creditAddress } = await billing.creditAddress({ tenant });
      const balanceBefore = BigInt(
        (await client.getBalance(creditAddress, denom)).amount
      );

      const result = await client.signAndBroadcast(
        tenant,
        [
          BillingMessageComposer.withTypeUrl.fundCredit({
            sender: tenant,
            tenant,
            amount: { denom, amount: CREDIT },
          }),
        ],
        fee
      );
      assertIsDeliverTxSuccess(result);

      const response = MsgFundCreditResponse.decode(
        result.msgResponses[0].value
      );
      expect(response.newBalance).toEqual({
        denom,
        amount: (balanceBefore + BigInt(CREDIT)).toString(),
      });

      expect(response.creditAddress).toEqual(creditAddress);

      const account = await billing.creditAccount({ tenant });
      expect(account.creditAccount.creditAddress).toEqual(creditAddress);
      expect(account.balances).toContainEqual(response.newBalance);
    }
  }, 60000);

  test("acknowledging leases opens one stream per tenant", async () => {
    lease1Uuid = await createLease(tenant1Client, tenant1Address);
    lease2Uuid = await createLease(tenant2Client, tenant2Address);

    const pending = await billing.lease({ leaseUuid: lease1Uuid });
    expect(pending.lease.state).toEqual(LeaseState.LEASE_STATE_PENDING);
    expect(pending.lease.providerUuid).toEqual(providerUuid);
    expect(await providerStreams()).toEqual([]);

    const result = await providerClient.signAndBroadcast(
      providerAddress,
      [
        BillingMessageComposer.withTypeUrl.acknowledgeLease({
          sender: providerAddress,
          leaseUuids: [lease1Uuid, lease2Uuid],
        }),
      ],
      fee
    );
    assertIsDeliverTxSuccess(result);
    const acknowledged = MsgAcknowledgeLeaseResponse.decode(
      result.msgResponses[0].value
    );
    expect(acknowledged.acknowledgedCount).toEqual(BigInt(2));

    const active = await billing.lease({ leaseUuid: lease1Uuid });
    expect(active.lease.state).toEqual(LeaseState.LEASE_STATE_ACTIVE);
    // Settlement is tracked on the stream; the chain no longer sets this.
    expect(active.lease.lastSettledAt).toBeUndefined();

    const streams = await providerStreams();
    expect(streams.map((stream) => stream.tenant).sort()).toEqual(
      [tenant1Address, tenant2Address].sort()
    );
    for (const stream of streams) {
      expect(stream.providerUuid).toEqual(providerUuid);
      expect(stream.denom).toEqual(denom);
      expect(stream.state.rate).toEqual(STREAM_RATE);
      expect(stream.state.leaseCount).toEqual(BigInt(1));
      expect(stream.state.exhaustedAt).toBeUndefined();
      expect(stream.state.arrears).toEqual("0");
      expect(stream.state.lastSettledAt.getTime()).toBeGreaterThan(0);
    }

    const byTenant = await billing.streamsByTenant({ tenant: tenant1Address });
    expect(
      byTenant.streams.filter((stream) => stream.providerUuid === providerUuid)
    ).toEqual(streams.filter((stream) => stream.tenant === tenant1Address));
  }, 60000);

  test("stream queries page with the cursor over RPC and REST", async () => {
    const firstPage = await billing.streamsByProvider({
      providerUuid,
      pagination: {
        key: new Uint8Array(),
        offset: BigInt(0),
        limit: BigInt(1),
        countTotal: false,
        reverse: false,
      },
    });
    expect(firstPage.streams.length).toEqual(1);
    expect(firstPage.pagination?.nextKey.length).toBeGreaterThan(0);

    const secondPage = await billing.streamsByProvider({
      providerUuid,
      pagination: {
        key: firstPage.pagination!.nextKey,
        offset: BigInt(0),
        limit: BigInt(1),
        countTotal: false,
        reverse: false,
      },
    });
    expect(secondPage.streams.length).toEqual(1);
    expect(secondPage.pagination?.nextKey.length ?? 0).toEqual(0);
    expect(
      [firstPage.streams[0].tenant, secondPage.streams[0].tenant].sort()
    ).toEqual([tenant1Address, tenant2Address].sort());

    const lcd = await liftedinit.ClientFactory.createLCDClient({
      restEndpoint,
    });
    const overRest = await lcd.liftedinit.billing.v1.streamsByProvider({
      providerUuid,
    });
    expect(overRest.streams.map((stream) => stream.tenant).sort()).toEqual(
      [tenant1Address, tenant2Address].sort()
    );
    expect(overRest.streams[0].provider_uuid).toEqual(providerUuid);
    expect(overRest.streams[0].state.rate).toEqual(STREAM_RATE);

    const tenantOverRest = await lcd.liftedinit.billing.v1.streamsByTenant({
      tenant: tenant2Address,
    });
    expect(
      tenantOverRest.streams.some(
        (stream) => stream.provider_uuid === providerUuid
      )
    ).toBe(true);
  }, 60000);

  test("withdraw pages across the provider's streams", async () => {
    await waitForNBlocks(providerClient, 3);

    const withdrawable = await billing.providerWithdrawable({ providerUuid });
    expect(withdrawable.leaseCount).toEqual(BigInt(2));
    expect(withdrawable.amounts.length).toEqual(1);
    expect(withdrawable.amounts[0].denom).toEqual(denom);
    expect(BigInt(withdrawable.amounts[0].amount)).toBeGreaterThan(BigInt(0));

    const settledBefore = new Map(
      (await providerStreams()).map((stream) => [
        stream.tenant,
        stream.state.lastSettledAt.getTime(),
      ])
    );
    expect(await providerClient.getBalance(payoutAddress, denom)).toEqual({
      denom,
      amount: "0",
    });

    if (amino) {
      // ENG-2269: nothing can be withdrawn under amino signing.
      await expect(withdrawPage(new Uint8Array())).rejects.toThrow(
        AMINO_SIGNATURE_REJECTED
      );
      expect((await providerStreams()).length).toEqual(2);
      return;
    }

    // One stream per message, so the second page is only reachable by echoing
    // the first response's next_key back as the request key.
    let key = new Uint8Array();
    let withdrawn = BigInt(0);
    const pages: MsgWithdrawResponse[] = [];
    do {
      const result = await withdrawPage(key);
      assertIsDeliverTxSuccess(result);
      const page = MsgWithdrawResponse.decode(result.msgResponses[0].value);
      pages.push(page);
      key = page.nextKey;
      withdrawn += BigInt(
        page.totalAmounts.find((coin) => coin.denom === denom)?.amount ?? "0"
      );
    } while (key.length > 0 && pages.length < 5);

    expect(pages.length).toEqual(2);
    expect(pages[0].hasMore).toBe(true);
    expect(pages[0].nextKey.length).toBeGreaterThan(0);
    expect(pages[1].hasMore).toBe(false);
    expect(pages[1].nextKey.length).toEqual(0);
    for (const page of pages) {
      expect(page.withdrawalCount).toEqual(BigInt(1));
      expect(page.payoutAddress).toEqual(payoutAddress);
      expect(page.totalAmounts.length).toEqual(1);
    }

    expect(withdrawn).toBeGreaterThan(BigInt(0));
    expect(await providerClient.getBalance(payoutAddress, denom)).toEqual({
      denom,
      amount: withdrawn.toString(),
    });

    // Withdrawing settles both streams without closing any lease.
    const streams = await providerStreams();
    expect(streams.length).toEqual(2);
    for (const stream of streams) {
      expect(stream.state.lastSettledAt.getTime()).toBeGreaterThan(
        settledBefore.get(stream.tenant)!
      );
      expect(stream.state.leaseCount).toEqual(BigInt(1));
    }
  }, 60000);

  test("a lease without a meta hash is created and cancelled", async () => {
    if (amino) {
      // ENG-2269.
      await expect(
        createLease(tenant1Client, tenant1Address, new Uint8Array())
      ).rejects.toThrow(AMINO_SIGNATURE_REJECTED);
      return;
    }

    const leaseUuid = await createLease(
      tenant1Client,
      tenant1Address,
      new Uint8Array()
    );
    const result = await tenant1Client.signAndBroadcast(
      tenant1Address,
      [
        BillingMessageComposer.withTypeUrl.cancelLease({
          tenant: tenant1Address,
          leaseUuids: [leaseUuid],
        }),
      ],
      fee
    );
    assertIsDeliverTxSuccess(result);

    const { lease } = await billing.lease({ leaseUuid });
    expect(lease.state).toEqual(LeaseState.LEASE_STATE_REJECTED);
    // A lease that was never acknowledged never joins a stream.
    expect((await providerStreams()).length).toEqual(2);
  }, 60000);

  test("lease-based withdrawal is rejected", async () => {
    await expect(
      providerClient.signAndBroadcast(
        providerAddress,
        [
          BillingMessageComposer.withTypeUrl.withdraw({
            sender: providerAddress,
            leaseUuids: [lease1Uuid],
            providerUuid: "",
            limit: BigInt(0),
            key: new Uint8Array(),
          }),
        ],
        fee
      )
    ).rejects.toThrow(/lease_uuids is no longer supported/);

    await expect(
      billing.withdrawableAmount({ leaseUuid: lease1Uuid })
    ).rejects.toThrow();
  }, 60000);

  test("closing the leases settles and removes the streams", async () => {
    const payoutBefore = BigInt(
      (await providerClient.getBalance(payoutAddress, denom)).amount
    );

    let settled = BigInt(0);
    for (const [client, tenant, leaseUuid] of [
      [tenant1Client, tenant1Address, lease1Uuid],
      [tenant2Client, tenant2Address, lease2Uuid],
    ] as const) {
      const result = await client.signAndBroadcast(
        tenant,
        [
          BillingMessageComposer.withTypeUrl.closeLease({
            sender: tenant,
            leaseUuids: [leaseUuid],
            reason: "e2e done",
          }),
        ],
        fee
      );
      assertIsDeliverTxSuccess(result);
      const closed = MsgCloseLeaseResponse.decode(result.msgResponses[0].value);
      expect(closed.closedCount).toEqual(BigInt(1));
      settled += BigInt(
        closed.totalSettledAmounts.find((coin) => coin.denom === denom)
          ?.amount ?? "0"
      );

      const { lease } = await billing.lease({ leaseUuid });
      expect(lease.state).toEqual(LeaseState.LEASE_STATE_CLOSED);
      expect(lease.closureReason).toEqual("e2e done");
    }

    // A stream left without leases is deleted.
    expect(await providerStreams()).toEqual([]);
    expect(
      (await billing.providerWithdrawable({ providerUuid })).amounts
    ).toEqual([]);

    const payoutAfter = BigInt(
      (await providerClient.getBalance(payoutAddress, denom)).amount
    );
    expect(payoutAfter - payoutBefore).toEqual(settled);
  }, 60000);
});
