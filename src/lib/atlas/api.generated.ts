// Generated from https://docs.atlas.layerzero.network/specs/openrpc.json by scripts/gen-atlas-types.mjs. Do not edit.
/* eslint-disable */

export type AccountAddress = string;
export type AccountHealth = { equity: Amount; unrealizedPnl: Amount; usedMargin: Amount; maintenanceMargin: Amount; availableToTrade: Amount; maintenanceBuffer: Amount; totalEquity: Amount; };
export type AccountLimits = { maxIsolatedUnits: number; maxOpenOrders: number; };
export type AccountState = ({ asOf: TimestampMs; staked: Balance[]; cross: CrossUnit; isolated: IsolatedUnit[]; terms: (TermsVersion | null); walletState: WalletState; deadManTimeoutSeconds?: number; deadManDeadlineNs?: Uint64String; walletAddress?: AccountAddress; limits?: AccountLimits; stpLevel: StpLevel; health?: AccountHealth; });
export type AdvanceInstructionKeyChange = ({ kind: "bind"; omsDelegateKey: OmsPublicKey; } | { kind: "remove"; });
export type AdvancedOrder = ({ parentOrderId: Uint64String; accountAddress: AccountAddress; clOrdId: ClientOrderId; marketId: number; marginMode: "cross" | "isolated"; parentVersion: Uint64String; strategy: (AdvancedOrderTpSl | AdvancedOrderTwap); });
export type AdvancedOrderChild = ({ clOrdId: ClientOrderId; role: "entry" | "takeProfit" | "stopLoss" | "twapSlice"; linked: boolean; outcomes: ChildOutcome[]; });
export type AdvancedOrderDetail = { projectedVersion: ProjectedVersion; parent: AdvancedOrder; children: AdvancedOrderChild[]; };
export type AdvancedOrderEntry = ({ clOrdId: ClientOrderId; plan: EntryPlan; state: "offered" | "working" | "done"; hasFills: boolean; });
export type AdvancedOrderPage = ({ projectedVersion: ProjectedVersion; items: AdvancedOrder[]; nextCursor: (Uint64String | null); });
export type AdvancedOrderResult = ({ type: "createAdvancedOrderResult" | "updateAdvancedOrderResult" | "cancelAdvancedOrderResult"; accountAddress: AccountAddress; clOrdId: ClientOrderId; parentOrderId: (Uint64String | null); result: OmsRequestResult; version: OmsVersion; });
export type AdvancedOrderSlot = ({ plan: SlotPlan; state: SlotState; childHasFills: boolean; childLogged: boolean; childCancelState: "notRequested" | "deciding" | "requested" | "notNeeded" | "done"; });
export type AdvancedOrderState = "open" | "closed";
export type AdvancedOrderStrategyType = "tpSl" | "twap";
export type AdvancedOrderTpSl = ({ type: "tpSl"; status: TpSlStatus; endReason: (EndReason | null); protects: ("long" | "short" | null); entry: (AdvancedOrderEntry | null); takeProfit: (AdvancedOrderSlot | null); stopLoss: (AdvancedOrderSlot | null); });
export type AdvancedOrderTwap = ({ type: "twap"; status: TwapStatus; endReason: (EndReason | null); side: Side; baseQty: PositiveDecimalString; durationSeconds: number; reduceOnly: boolean; startedAtMs: number; deadlineMs: number; opportunities: number; filledQty: DecimalString; remainingQty: DecimalString; averagePrice: (PositiveDecimalString | null); skip: ("belowFloor" | "noPrice" | null); });
export type AdvancedOrderType = "limit" | "market";
export type AdvancedTimeInForce = "gtc" | "ioc";
export type Amount = string;
export type AssetInfo = { assetId: number; symbol: string; decimals: number; withdrawalMinimum: PositiveDecimalString; withdrawalZones: number[]; };
export type BBO = { marketId: number; s: Symbol; b: DecimalString; B: DecimalString; a: DecimalString; A: DecimalString; T: TimestampMs; };
export type Balance = ({ place: "staked" | "cross" | "isolated"; symbol?: Symbol; asset: string; assetId: number; total: DecimalString; available: DecimalString; held: DecimalString; unstakeDueNs?: Uint64String; });
export type BindingBuilderFeeCap = { perpBps: DecimalString; spotBps: DecimalString; };
export type Builder = ({ builderId: BuilderId; terms: (TermsVersion | null); stats: (BuilderStats | null); });
export type BuilderId = string;
export type BuilderPayout = ({ payoutId: string; kind: "builder_fee" | "builder_rebate"; periodStart: TimestampMs; periodEnd: TimestampMs; paidAt: TimestampMs; asset: string; assetId: number; amount: DecimalString; creditedAccountAddress: AccountAddress; });
export type BuilderPayoutPage = ({ tier: BuilderTier; rows: BuilderPayout[]; nextCursor: (string | null); nextPayoutAt: (TimestampMs | null); });
export type BuilderStats = { window?: HistoryWindow; interval: Interval; totals: { builderVolume: DecimalString; appVolume: DecimalString; builderFee: DecimalString; stampedUsers: Uint64Number; newUsers: Uint64Number; }; series: { t: TimestampMs; partial: boolean; builderVolumePerps: DecimalString; builderVolumeSpot: DecimalString; appVolume: DecimalString; builderFee: DecimalString; stampedUsers: Uint64Number; newUsers: Uint64Number; }[]; asOf: TimestampMs; };
export type BuilderTier = ({ tier: (string | null); rebatePct: (DecimalString | null); qualifiedBy: ("volume" | "staking" | null); stakedZro: (DecimalString | null); builderVolume14d: (DecimalString | null); nextTier: (BuilderTierThreshold | null); snapshotAt: (TimestampMs | null); });
export type BuilderTierTable = { tiers: BuilderTierThreshold[]; };
export type BuilderTierThreshold = { tier: string; rebatePct: DecimalString; builderVolume14d: DecimalString; stakedZro: DecimalString; };
export type BuilderUser = ({ walletAddress: AccountAddress; stampedAt?: TimestampMs; builderVolume: DecimalString; appVolume: DecimalString; builderFee: DecimalString; builderRebate: (DecimalString | null); });
export type BuilderUserPage = ({ periodStart: TimestampMs; periodEnd: TimestampMs; rows: BuilderUser[]; nextCursor: (string | null); asOf: TimestampMs; });
export type CancelAdvancedOrderResult = AdvancedOrderResult & { type?: "cancelAdvancedOrderResult"; };
export type CancelAllOrdersAfterApplied = { type: "cancelAllOrdersAfterApplied"; txId: TxId; accountAddress: AccountAddress; receivedAtNs: Uint64String; deadlineNs?: Uint64String; };
export type CancelAllOrdersAfterResult = CancelAllOrdersAfterApplied;
export type CancelAllOrdersApplied = { type: "cancelAllOrdersApplied"; txId: TxId; accountAddress: AccountAddress; cancelledCount: number; };
export type CancelAllOrdersResult = CancelAllOrdersApplied;
export type CancelApplied = { type: "cancelApplied"; txId: TxId; accountAddress: AccountAddress; requestClOrdId: ClientOrderId; origClOrdId?: ClientOrderId; origOrderId?: OrderId; marketId?: number; orderId?: OrderId; seq?: Uint64Number; };
export type CancelOrderResult = CancelApplied;
export type Candle = { marketId: number; t: TimestampMs; T: TimestampMs; s: Symbol; i: Interval; o: DecimalString; h: DecimalString; l: DecimalString; c: DecimalString; v: DecimalString; n: number; x: boolean; };
export type ChildOutcome = (({ answered: ({ refusal: ("orderRejected" | "commandRejected" | "declined" | null); orderId: (Uint64String | null); coreRevision: (Uint64String | null); }); }) | { filled: { orderId: Uint64String; price: DecimalString; quantity: DecimalString; fact: { revision: Uint64String; ordinal: number; }; }; } | "ended");
export type ClientOrderId = string;
export type CommandKind = string;
export type CommittedRef = { revision: Uint64String; position: Uint64String; };
export type CreateAdvancedOrderResult = AdvancedOrderResult & { type?: "createAdvancedOrderResult"; };
export type CreateSignerPolicyApplied = { type: "createSignerPolicyApplied"; txId: TxId; identity: EvmAddress; threshold: number; members: EvmAddress[]; };
export type CreateSignerPolicyResult = CreateSignerPolicyApplied;
export type CrossUnit = { balances: Balance[]; positions: Position[]; };
export type DecimalString = string;
export type EnableBuilderApplied = { type: "enableBuilderApplied"; digest: string; accountAddress: AccountAddress; builderId: BuilderId; terms: TermsVersion; issuedAt: TimestampMs; stampedAtMs?: TimestampMs; };
export type EnableTradingResult = { type: "enableTradingApplied"; wallet: AccountAddress; committed: CommittedRef; stamped?: boolean; stampedAtMs?: TimestampMs; };
export type EndReason = "client" | "invalid" | "liquidated" | "expired" | "reduceOnlyTrim" | "forceClose" | "childRejected" | "omsKeyRevoked" | "marketClosed" | "positionFlat";
export type EntryPlan = { side: Side; baseQty: PositiveDecimalString; orderType: AdvancedOrderType; limitPrice?: PositiveDecimalString; timeInForce: AdvancedTimeInForce; };
export type ErrorCode = number;
export type EvmAddress = string;
export type FeeTier = ({ walletAddress: AccountAddress; userTier: (string | null); weightedVolume14d: (DecimalString | null); nextTier: ({ tier: string; weightedVolume14d: DecimalString; } | null); snapshotAt: (TimestampMs | null); });
export type Fill = ({ tradeId: TradeId; accountAddress: AccountAddress; orderId?: string; clOrdId?: ClientOrderId; marketId: number; seq?: number; side: Side; price: DecimalString; size: DecimalString; fee: DecimalString; liquidity?: Liquidity; timestamp: TimestampMs; kind?: "vault_assignment" | "adl"; signerRole?: "owner" | "agent"; agentPubkeyX?: string; agentPubkeyY?: string; builderId?: BuilderId; builderFee?: DecimalString; liquidation?: boolean; realizedPnl?: DecimalString; direction?: "open_long" | "open_short" | "close_long" | "close_short" | "long_to_short" | "short_to_long"; startPosition?: DecimalString; txId?: TxId; parentOrderId?: Uint64String; origin?: "entry" | "take_profit" | "stop_loss"; });
export type FillHistoryPage = ({ rows: Fill[]; coveredThrough: (TimestampMs | null); nextCursor: (string | null); });
export type FundingHistoryPage = ({ rows: FundingPayment[]; nextCursor: (string | null); });
export type FundingPayment = ({ accountAddress: AccountAddress; marketId: number; symbol: Symbol; sessionId: Uint64String; marginMode: "cross" | "isolated"; settlementHeight: number; settlementTsMs: TimestampMs; positionQuantity: DecimalString; fundingRate: DecimalString; markPrice: DecimalString; payment: DecimalString; });
export type FundingRate = { marketId: number; symbol: Symbol; sessionId: Uint64String; rateBps: DecimalString; timestamp: TimestampMs; };
export type FundingRateHistoryPage = ({ rows: FundingRate[]; nextCursor: (string | null); coveredThrough: (TimestampMs | null); });
export type HistoryWindow = "day" | "week" | "month" | "all_time";
export type IndexPriceHistoryPage = ({ rows: IndexPricePoint[]; nextCursor: (string | null); coveredThrough: (TimestampMs | null); });
export type IndexPricePoint = ({ asset: string; assetId: number; indexPrice?: (DecimalString | null); anchor?: (DecimalString | null); freshSources?: (number | null); regime?: ("open" | "pre" | "rth" | "ah" | "overnight" | "dark" | "fut_open" | "fut_halt" | "fut_dark" | "otc_open" | "weekend_thin" | "globex_open" | "auction_open" | "auction_close" | "calc_open" | "official_close" | "fut_settle" | "fixing" | "limit" | "settle" | "weekend" | "holiday" | null); quality: "ok" | "degraded" | "held"; calcTimestamp?: (TimestampMs | null); timestamp: TimestampMs; });
export type InstructionKeyScope = "INSTRUCTION_KEY_SCOPE_REDUCE_ONLY" | "INSTRUCTION_KEY_SCOPE_FULL";
export type InterestRate = { assetId: Uint64String; rateBps: DecimalString; };
export type InterestRateHistoryPage = ({ rows: InterestRatePoint[]; nextCursor: (string | null); coveredThrough: (TimestampMs | null); });
export type InterestRatePoint = ({ assetId: Uint64String; rateBps: DecimalString; sessionId: (Uint64String | null); timestamp: TimestampMs; });
export type Interval = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export type IocRemainder = (IocRemainderNotApplicable | IocRemainderExpired);
export type IocRemainderExpired = { kind: "expired"; expiredSize: Size; };
export type IocRemainderNotApplicable = { kind: "notApplicable"; };
export type IsolatedUnit = { marketId: number; symbol: Symbol; balance: Balance; position?: Position; };
export type JsonRpcError = { code: ErrorCode; message: string; data?: JsonRpcErrorData; };
export type JsonRpcErrorData = { clOrdId?: ClientOrderId; retryAfterMs?: number; };
export type KeyBinding = { accountAddress: AccountAddress; scope: InstructionKeyScope; builderFeeCap: BindingBuilderFeeCap; nonceMode: NonceMode; lastGaplessNonce?: Uint64String; };
export type KeyInfo = { instructionKey: EvmAddress; bindings: KeyBinding[]; };
export type KeyList = ({ walletAddress: AccountAddress; ownerAddress: (EvmAddress | null); ownerKeyNonce: Uint64String; keys: KeyInfo[]; });
export type LedgerEntry = ({ transactionId: string; legIndex: number; timestamp: TimestampMs; type: "fill" | "deposit" | "withdrawal" | "transfer" | "funding" | "interest" | "liquidation" | "adl" | "force_close"; kind?: "internal" | "isolated_add" | "isolated_remove" | "vault_assignment" | "purse_credit" | "stake" | "unstake" | "unstake_release"; causeId: string; asset: string; assetId: number; amountDelta: DecimalString; reason: "trade" | "fee" | "funding" | "interest" | "transfer" | "deposit" | "withdrawal" | "liquidation" | "adl" | "force_close"; symbol?: Symbol; orderId?: OrderId; memo?: string; });
export type LedgerPage = ({ rows: LedgerEntry[]; nextCursor: (string | null); coveredThrough: (TimestampMs | null); });
export type LimitImmediateOutcome = "resting" | "filled" | "partial";
export type Liquidity = "maker" | "taker";
export type MarkPriceHistoryPage = ({ rows: MarkPricePoint[]; nextCursor: (string | null); coveredThrough: (TimestampMs | null); });
export type MarkPricePoint = { marketId: number; symbol: Symbol; markPrice: DecimalString; timestamp: TimestampMs; };
export type Nonce = (NonceGapless | NonceIncreasing);
export type NonceGapless = { gapless_nonce: Uint64String; expires_at: Uint64String; };
export type NonceIncreasing = { time_stamp_nonce: Uint64String; };
export type NonceMode = "GAPLESS" | "INCREASING";
export type OmsDelegateKey = ({ accountAddress: AccountAddress; omsDelegateKey: OmsPublicKey; status: "bindable" | "bound"; });
export type OmsPublicKey = string;
export type OmsRejectReason = "notOwner" | "unknownTarget" | "notOpen" | "occupied" | "underWork" | "reduceOnly" | "account" | "malformed" | "instrument" | "plan" | "delegateKeyNotLive" | "keyNotBound";
export type OmsRequestResult = ("accepted" | { rejected: OmsRejectReason; });
export type OmsVersion = Uint64String;
export type Order = ({ orderId?: string; historyId?: string; accountAddress: AccountAddress; clOrdId?: ClientOrderId; txId?: TxId; marketId: number; seq?: number; side: Side; type: OrderType; price: (DecimalString | null); size: DecimalString; status: OrderStatus; statusReason?: ("ACCOUNT_NOT_FOUND" | "BALANCE_EXCEEDED" | "BUILDER_FEE_CAP_EXCEEDED" | "BUILDER_FEE_OUT_OF_RANGE" | "CLIENT_ORDER_ID_ALREADY_SET" | "CLOSE_PRICE_BOUND_EXCEEDED" | "FEE_SCHEDULE_NOT_FOUND" | "FEE_STATE_UNAVAILABLE" | "FX_UNUSABLE" | "INSURANCE_WALLET_POSITION_NOT_PERMITTED" | "ISOLATED_UNIT_LIMIT_EXCEEDED" | "LIQUIDATION_ACTIVE" | "MARGIN_EXCEEDED" | "MARGIN_MODE_MISMATCH" | "MARGIN_MODE_NOT_PERMITTED" | "MARGIN_UNIT_EXIT_ONLY" | "MARKET_NOT_FOUND" | "MATCH_VISIT_CAP_EXCEEDED" | "OPENING_MARGIN_INVALID" | "OPENING_MARGIN_NOT_PERMITTED" | "OPEN_ORDER_LIMIT_EXCEEDED" | "ORDER_MALFORMED" | "ORDER_NOT_FOUND" | "ORDER_SIZE_EXCEEDED" | "ORDER_SIZE_OUT_OF_RANGE" | "ORDER_TYPE_INVALID" | "POSITION_NOTIONAL_CAP_EXCEEDED" | "POSITION_NOT_FOUND" | "POST_ONLY_TAKE_NOT_PERMITTED" | "PRICE_COLLAR_EXCEEDED" | "PRICE_TICK_INVALID" | "REDUCE_ONLY_BUDGET_EXCEEDED" | "REDUCE_ONLY_INVALID" | "RISK_UNAVAILABLE" | "WALLET_EXIT_ONLY" | "WALLET_PENDING" | "WITHDRAWABLE_EXCEEDED" | "DEAD_MAN" | "FOK_KILLED" | "FORCE_CLOSE" | "IOC_EXPIRED" | "LIQUIDATION" | "REDUCE_ONLY_TRIM" | "SELF_TRADE"); timeInForce?: "gtc" | "ioc" | "fok"; postOnly?: boolean; reduceOnly: boolean; filledSize: DecimalString; remainingSize: DecimalString; trimmedSize: DecimalString; avgFillPrice: DecimalString; marginMode?: "cross" | "isolated"; createdAt: TimestampMs; updatedAt: TimestampMs; signerRole?: "owner" | "agent"; agentPubkeyX?: string; agentPubkeyY?: string; builderId?: BuilderId; builderFeeRateBps?: DecimalString; stpLevel?: StpLevel; stpTakerAccount?: AccountAddress; parentOrderId?: Uint64String; origin?: "entry" | "take_profit" | "stop_loss"; });
export type OrderBookLevel = { price: DecimalString; size: DecimalString; };
export type OrderBookSnapshot = { marketId: number; symbol: Symbol; bids: OrderBookLevel[]; asks: OrderBookLevel[]; timestamp: TimestampMs; };
export type OrderHistoryPage = ({ rows: Order[]; coveredThrough: (TimestampMs | null); nextCursor: (string | null); });
export type OrderId = string;
export type OrderLookupResult = (Order | null);
export type OrderStatus = "accepted" | "open" | "partially_filled" | "filled" | "cancelled" | "rejected" | "expired";
export type OrderType = "limit" | "market";
export type PlaceOrderAccepted = ({ type: "placeOrderAccepted"; txId: TxId; accountAddress: AccountAddress; clOrdId: ClientOrderId; marketId: number; side: Side; orderType: "limit" | "market"; price?: Price; size: Size; filledSize: Size; avgFillPrice: Price; leavesQty: Size; orderId: OrderId; seq: Uint64Number; immediateOutcome: LimitImmediateOutcome; iocRemainder: IocRemainder; });
export type PlaceOrderResult = PlaceOrderAccepted;
export type PlatformStats = { window: HistoryWindow; volumeQuote: { perps: DecimalString; spot: DecimalString; total: DecimalString; }; tradeCount: { perps: Uint64Number; spot: Uint64Number; total: Uint64Number; }; openInterestValue: DecimalString; traders: Uint64Number; activeBuilders: Uint64Number; markets: Uint64Number; asOf: TimestampMs; };
export type Policy = { identity: EvmAddress; threshold: number; members: EvmAddress[]; };
export type PortfolioHistory = ({ accountAddress: AccountAddress; windows: PortfolioWindow[]; coveredThrough: (TimestampMs | null); });
export type PortfolioPoint = { timestamp: TimestampMs; value: DecimalString; };
export type PortfolioWindow = ({ window: HistoryWindow; accountValueHistory: PortfolioPoint[]; pnlHistory: (PortfolioPoint[] | null); volume: DecimalString; });
export type Position = ({ marketId: number; symbol: Symbol; size: DecimalString; entryPrice?: DecimalString; unrealizedPnl?: Amount; realizedPnl?: DecimalString; cumulativeFunding?: DecimalString; isolatedMargin?: Amount; marginMode: "cross" | "isolated"; liquidationPrice?: Price; });
export type PositiveDecimalString = string;
export type Price = string;
export type ProjectedVersion = Uint64String;
export type ReplaceOrderApplied = { type: "replaceOrderApplied"; txId: TxId; accountAddress: AccountAddress; requestClOrdId: ClientOrderId; origClOrdId?: ClientOrderId; origOrderId?: OrderId; marketId: number; orderId: OrderId; seq: Uint64Number; filledSize: Size; avgFillPrice: Price; leavesQty: Size; immediateOutcome: LimitImmediateOutcome; iocRemainder: IocRemainder; };
export type ReplaceOrderResult = ReplaceOrderApplied;
export type ReportFilterType = "order" | "fill" | "balance" | "position" | "payment" | "walletState" | "accountReport" | "reject";
export type ReportNo = Uint64String;
export type RotateOwnerKeyResult = { type: "rotateOwnerKeyApplied"; txId: TxId; wallet: AccountAddress; };
export type SendRawMessageResult = (EnableTradingResult | EnableBuilderApplied);
export type SendTransactionResult = (PlaceOrderResult | CancelOrderResult | ReplaceOrderResult | CancelAllOrdersResult | CancelAllOrdersAfterResult | SetInstructionKeyResult | SetInstructionKeyBindResult | SetWalletConfigBatchedResult | EnableTradingResult | SetStpLevelResult | CreateAdvancedOrderResult | UpdateAdvancedOrderResult | CancelAdvancedOrderResult | SetAdvanceInstructionKeyResult | RotateOwnerKeyResult | CreateSignerPolicyResult | EnableBuilderApplied | TransactionSubmitted);
export type SetAdvanceInstructionKeyResult = { type: "setAdvanceInstructionKeyResult"; accountAddress: AccountAddress; instructionKey: EvmAddress; change: AdvanceInstructionKeyChange; result: OmsRequestResult; version: OmsVersion; };
export type SetInstructionKeyApplied = { type: "setInstructionKeyApplied"; txId: TxId; accountAddress: AccountAddress; stampedAtMs: TimestampMs; };
export type SetInstructionKeyBindApplied = { type: "setInstructionKeyApplied"; wallet: AccountAddress; committed: CommittedRef; };
export type SetInstructionKeyBindResult = SetInstructionKeyBindApplied;
export type SetInstructionKeyResult = SetInstructionKeyApplied;
export type SetStpLevelResult = { type: "setStpLevelApplied"; wallet: AccountAddress; level: StpLevel; committed: CommittedRef; };
export type SetWalletConfigBatchedApplied = { type: "setWalletConfigBatchedApplied"; wallet: AccountAddress; committed: CommittedRef; };
export type SetWalletConfigBatchedResult = SetWalletConfigBatchedApplied;
export type Side = "buy" | "sell";
export type SignedTransaction = ({ txId: TxId; chainId: number; authority: AccountAddress; signer: EvmAddress; nonce: Nonce; kind: string; command: string; sigSuite: string; domainChainId: (Uint64String | null); proof: string; envelope: string; });
export type SignedTransactionResult = (SignedTransaction | null);
export type SignerPolicyLookupResult = (Policy | null);
export type SigningInfo = { chainId: number; transactionDomain: TransactionSigningDomain; };
export type Size = string;
export type SlotPlan = { triggerRef: TriggerRef; triggerPrice: PositiveDecimalString; orderType: AdvancedOrderType; limitPrice?: PositiveDecimalString; timeInForce: AdvancedTimeInForce; };
export type SlotState = ("pending" | "armed" | "triggered" | "complete" | { faulted: "positionNotOnQtyGrid"; } | { cancelled: EndReason; });
export type StakingState = ({ walletAddress: AccountAddress; stakingTier: (string | null); stakedZro: (DecimalString | null); nextTier: ({ tier: string; stakedZro: DecimalString; } | null); snapshotAt: (TimestampMs | null); });
export type Statement = { label: string; value: string; };
export type StpLevel = "account" | "wallet";
export type SubscribeInterval = string;
export type SubscribeParams = (({ stream: "trades" | "ticker" | "mark_price" | "bbo"; marketId: number; }) | { stream: "order_book"; marketId: number; interval?: SubscribeInterval; } | { stream: "candles"; marketId: number; interval: SubscribeInterval; } | ({ stream: "orders" | "account"; accountAddress: AccountAddress; types?: ReportFilterType[]; afterReportNo?: ReportNo; }) | { stream: "advanced_orders"; accountAddress: AccountAddress; strategies: AdvancedOrderStrategyType[]; });
export type SubscriptionId = string;
export type Symbol = string;
export type SymbolInfo = ({ symbol: string; marketId?: number; baseAsset: string; baseAssetId?: number; quoteAsset: string; quoteAssetId?: number; kind?: "perp" | "spot"; tickSize: Price; lotSize: Size; minOrderSize: Size; maxOrderSize: Size; minOrderNotional: PositiveDecimalString; maxOrderNotional: PositiveDecimalString; passiveCollarBps: number; aggressiveCollarBps: number; baseDecimals: number; quoteDecimals: number; priceScale: number; qtyScale: number; multiplier: PositiveDecimalString; status: "ACTIVE" | "INACTIVE"; mode: "NORMAL" | "REDUCE_ONLY" | "CLOSE_ONLY"; imrBps?: number; mmrBps?: number; liquidationPenaltyBps?: number; maxPositionNotionalUsd?: PositiveDecimalString; marginTiers?: { notional_cap_usd: number; imr_bps: number; mmr_bps: number; }[]; });
export type Terms = { terms: TermsVersion; effectiveAt: TimestampMs; documentUrl: string; };
export type TermsVersion = { id: string; version: string; contentHash: string; };
export type Ticker = ({ marketId: number; symbol: string; bestBid: DecimalString; bestAsk: DecimalString; lastPrice: DecimalString; lastSize: DecimalString; open24h: DecimalString; high24h: DecimalString; low24h: DecimalString; volume24h: DecimalString; volumeQuote24h: DecimalString; tradeCount24h: Uint64Number; priceChange24h: DecimalString; priceChangePct24h: DecimalString; mode: "normal" | "reduce_only" | "close_only"; timestamp: TimestampMs; markPrice?: DecimalString; fundingRate?: DecimalString; nextFundingTime?: TimestampMs; impactBid?: DecimalString; impactAsk?: DecimalString; openInterest?: DecimalString; openInterestValue?: DecimalString; indexPrice?: DecimalString; });
export type TimestampMs = number;
export type TpSlStatus = "pending" | "armed" | "triggered" | "complete" | "cancelled";
export type Trade = { marketId: number; symbol: Symbol; price: Price; size: Size; side: Side; timestamp: TimestampMs; tradeId: TradeId; liquidation?: boolean; };
export type TradeHistoryPage = ({ rows: Trade[]; nextCursor: (string | null); });
export type TradeId = string;
export type TransactionHistoryPage = ({ rows: TransactionRecord[]; nextCursor: (string | null); });
export type TransactionReceipt = { txId: TxId; status: "committed"; };
export type TransactionReceiptResult = (TransactionReceipt | null);
export type TransactionRecord = ({ txId: TxId; accountAddress: AccountAddress; kind: CommandKind; createdAt: TimestampMs; status: "pending" | "completed"; result: (null | SendTransactionResult); error: (null | JsonRpcError); }) & ({ status?: "pending"; result?: null; error?: null; } | { status?: "completed"; result?: Record<string, unknown>; error?: null; } | { status?: "completed"; result?: null; error?: Record<string, unknown>; });
export type TransactionSigningDomain = { name: string; version: string; salt: string; };
export type TransactionSubmitted = { status: "ok"; transferId?: string; };
export type TransferCursor = string;
export type TransferHistoryPage = ({ rows: TransferRecord[]; nextCursor: (TransferCursor | null); });
export type TransferRecord = ({ transferId: string; accountAddress: AccountAddress; direction: "in" | "out"; assetId: number; amount: PositiveDecimalString; memo: string; status: "transferComplete"; timestampMs: TimestampMs; });
export type TriggerRef = "mark" | "index" | "last";
export type TwapStatus = "running" | "filled" | "ended" | "stopped";
export type TxId = string;
export type Uint64Number = number;
export type Uint64String = string;
export type UpdateAdvancedOrderResult = AdvancedOrderResult & { type?: "updateAdvancedOrderResult"; };
export type VersionInfo = { version: string; gitSha: string; commitTime: string; buildTime: string; signing: SigningInfo; };
export type WalletAccount = ({ accountAddress: AccountAddress; kind: "main" | "sub"; });
export type WalletAccounts = { walletAddress: AccountAddress; accounts: WalletAccount[]; subAccountsUsed: number; };
export type WalletState = "pending" | "active" | "exit_only";

export interface AtlasMethods {
  "atlas.getBalances": { params: { accountAddress?: AccountAddress; }; result: Balance[] };
  "atlas.getPositions": { params: { marketId?: number; accountAddress: AccountAddress; }; result: Position[] };
  "atlas.getTransfers": { params: { accountAddress: AccountAddress; transferId?: string; limit?: number; cursor?: TransferCursor; }; result: TransferHistoryPage };
  "atlas.getLedger": { params: { accountAddress: AccountAddress; asset?: string; type?: "fill" | "deposit" | "withdrawal" | "transfer" | "funding" | "interest" | "liquidation" | "adl" | "force_close"; from?: TimestampMs; to?: TimestampMs; limit?: number; cursor?: string; }; result: LedgerPage };
  "atlas.getAccountState": { params: { accountAddress: AccountAddress; }; result: AccountState };
  "atlas.getKeys": { params: { accountAddress: AccountAddress; }; result: KeyList };
  "atlas.getSignerPolicy": { params: { identity: EvmAddress; }; result: SignerPolicyLookupResult };
  "atlas.getVersion": { params: {  }; result: VersionInfo };
  "atlas.getAccounts": { params: { walletAddress: AccountAddress; }; result: WalletAccounts };
  "atlas.getPortfolioHistory": { params: { accountAddress: AccountAddress; window?: HistoryWindow; }; result: PortfolioHistory };
  "atlas.getTerms": { params: { id?: string; version?: string; }; result: Terms[] };
  "atlas.getBuilder": { params: { accountAddress: AccountAddress; window?: HistoryWindow; from?: TimestampMs; to?: TimestampMs; interval?: Interval; }; result: Builder };
  "atlas.getBuilderPayouts": { params: { accountAddress: AccountAddress; limit?: number; cursor?: string; }; result: BuilderPayoutPage };
  "atlas.getBuilderTiers": { params: {  }; result: BuilderTierTable };
  "atlas.getFeeTier": { params: { accountAddress: AccountAddress; }; result: FeeTier };
  "atlas.getStakingState": { params: { accountAddress: AccountAddress; }; result: StakingState };
  "atlas.getBuilderUsers": { params: { accountAddress: AccountAddress; periodStart?: TimestampMs; limit?: number; cursor?: string; }; result: BuilderUserPage };
  "atlas.getPlatformStats": { params: { window?: HistoryWindow; }; result: PlatformStats };
  "atlas.getTime": { params: {  }; result: TimestampMs };
  "atlas.getSymbols": { params: { kind?: "perp" | "spot"; sortBy?: "symbol" | "marketId" | "baseAsset" | "quoteAsset" | "kind" | "status" | "mode"; sortDir?: "asc" | "desc"; query?: string; status?: "ACTIVE" | "INACTIVE"; mode?: "NORMAL" | "REDUCE_ONLY" | "CLOSE_ONLY"; quoteAsset?: string; limit?: number; offset?: number; }; result: SymbolInfo[] };
  "atlas.getAssets": { params: {  }; result: AssetInfo[] };
  "atlas.getOrderBook": { params: { marketId: number; depth?: number; }; result: OrderBookSnapshot };
  "atlas.getTicker": { params: { marketId: number; }; result: Ticker };
  "atlas.getBBO": { params: { marketId: number; }; result: BBO };
  "atlas.getTrades": { params: { marketId: number; limit?: number; cursor?: string; }; result: TradeHistoryPage };
  "atlas.getCandles": { params: { marketId: number; interval: Interval; from?: TimestampMs; to?: TimestampMs; limit?: number; }; result: Candle[] };
  "atlas.getTickers": { params: { symbol?: string; marketIds?: number[]; symbols?: string[]; }; result: Ticker[] };
  "atlas.getInterestRates": { params: {  }; result: InterestRate[] };
  "atlas.getInterestRateHistory": { params: { assetId: Uint64String; from?: TimestampMs; to?: TimestampMs; limit?: number; cursor?: string; }; result: InterestRateHistoryPage };
  "atlas.getFundingRateHistory": { params: { marketId: number; from?: TimestampMs; to?: TimestampMs; limit?: number; cursor?: string; }; result: FundingRateHistoryPage };
  "atlas.getMarkPriceHistory": { params: { marketId: number; limit?: number; cursor?: string; }; result: MarkPriceHistoryPage };
  "atlas.getIndexPriceHistory": { params: { asset: string; limit?: number; cursor?: string; }; result: IndexPriceHistoryPage };
  "atlas.sendRawTransaction": { params: [rawTx: string]; result: SendTransactionResult };
  "atlas.sendWalletReadyRequest": { params: [kind: "enableTrading" | "enableBuilder", rawTx: string, statements: Statement[]]; result: (EnableTradingResult | EnableBuilderApplied) };
  "atlas.sendRawMessage": { params: [rawMessage: string]; result: SendRawMessageResult };
  "atlas.getOrder": { params: { orderId: OrderId; }; result: OrderLookupResult };
  "atlas.getOrderByClOrdId": { params: { accountAddress: AccountAddress; clOrdId: ClientOrderId; }; result: OrderLookupResult };
  "atlas.getOpenOrders": { params: { marketId?: number; accountAddress?: AccountAddress; limit?: number; cursor?: string; }; result: OrderHistoryPage };
  "atlas.getFills": { params: { marketId?: number; limit?: number; accountAddress?: AccountAddress; signer?: "owner" | "agent"; from?: TimestampMs; to?: TimestampMs; cursor?: string; }; result: FillHistoryPage };
  "atlas.getOrderHistory": { params: { marketId?: number; accountAddress: AccountAddress; limit?: number; signer?: "owner" | "agent"; from?: TimestampMs; to?: TimestampMs; cursor?: string; }; result: OrderHistoryPage };
  "atlas.getFundingHistory": { params: { accountAddress: AccountAddress; marketId?: number; limit?: number; cursor?: string; from?: TimestampMs; to?: TimestampMs; }; result: FundingHistoryPage };
  "atlas.getOmsDelegateKey": { params: { accountAddress: AccountAddress; }; result: OmsDelegateKey };
  "atlas.getAdvancedOrders": { params: { accountAddress: AccountAddress; strategies: AdvancedOrderStrategyType[]; state?: AdvancedOrderState; cursor?: Uint64String; limit?: number; minVersion?: Uint64String; }; result: AdvancedOrderPage };
  "atlas.getAdvancedOrder": { params: { accountAddress: AccountAddress; parentOrderId: Uint64String; minVersion?: Uint64String; }; result: AdvancedOrderDetail };
  "atlas.getTransactionReceipt": { params: { txId: TxId; }; result: TransactionReceiptResult };
  "atlas.getTransactionByHash": { params: { txId: TxId; }; result: SignedTransactionResult };
  "atlas.getTransactions": { params: { accountAddress: AccountAddress; txId?: TxId; kind?: CommandKind; from?: TimestampMs; to?: TimestampMs; limit?: number; cursor?: string; }; result: TransactionHistoryPage };
}

export const ATLAS_METHOD_PATHS: Record<keyof AtlasMethods, string> = {
  "atlas.getBalances": "/account/rpc",
  "atlas.getPositions": "/account/rpc",
  "atlas.getTransfers": "/account/rpc",
  "atlas.getLedger": "/account/rpc",
  "atlas.getAccountState": "/account/rpc",
  "atlas.getKeys": "/account/rpc",
  "atlas.getSignerPolicy": "/account/rpc",
  "atlas.getVersion": "/seq/rpc",
  "atlas.getAccounts": "/account/rpc",
  "atlas.getPortfolioHistory": "/account/rpc",
  "atlas.getTerms": "/account/rpc",
  "atlas.getBuilder": "/account/rpc",
  "atlas.getBuilderPayouts": "/account/rpc",
  "atlas.getBuilderTiers": "/account/rpc",
  "atlas.getFeeTier": "/account/rpc",
  "atlas.getStakingState": "/account/rpc",
  "atlas.getBuilderUsers": "/account/rpc",
  "atlas.getPlatformStats": "/market/rpc",
  "atlas.getTime": "/seq/rpc",
  "atlas.getSymbols": "/market/rpc",
  "atlas.getAssets": "/market/rpc",
  "atlas.getOrderBook": "/market/rpc",
  "atlas.getTicker": "/market/rpc",
  "atlas.getBBO": "/market/rpc",
  "atlas.getTrades": "/market/rpc",
  "atlas.getCandles": "/market/rpc",
  "atlas.getTickers": "/market/rpc",
  "atlas.getInterestRates": "/market/rpc",
  "atlas.getInterestRateHistory": "/market/rpc",
  "atlas.getFundingRateHistory": "/market/rpc",
  "atlas.getMarkPriceHistory": "/market/rpc",
  "atlas.getIndexPriceHistory": "/market/rpc",
  "atlas.sendRawTransaction": "/seq/tx",
  "atlas.sendWalletReadyRequest": "/seq/tx",
  "atlas.sendRawMessage": "/seq/tx",
  "atlas.getOrder": "/account/rpc",
  "atlas.getOrderByClOrdId": "/account/rpc",
  "atlas.getOpenOrders": "/account/rpc",
  "atlas.getFills": "/account/rpc",
  "atlas.getOrderHistory": "/account/rpc",
  "atlas.getFundingHistory": "/account/rpc",
  "atlas.getOmsDelegateKey": "/account/rpc",
  "atlas.getAdvancedOrders": "/account/rpc",
  "atlas.getAdvancedOrder": "/account/rpc",
  "atlas.getTransactionReceipt": "/account/rpc",
  "atlas.getTransactionByHash": "/account/rpc",
  "atlas.getTransactions": "/account/rpc",
};
