// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.13;

import {Test, console} from "forge-std/Test.sol";
import {PythLazer} from "../src/PythLazer.sol";
import {PythLazerLib} from "../src/PythLazerLib.sol";
import {PythLazerStructs} from "../src/PythLazerStructs.sol";
import "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

contract PythLazerTest is Test {
    PythLazer public pythLazer;
    address owner;

    /// A signed update produced by the signer below.
    bytes constant VERIFY_TEST_UPDATE =
        hex"2a22999a9ee4e2a3df5affd0ad8c7c46c96d3b5ef197dd653bedd8f44a4b6b69b767fbc66341e80b80acb09ead98c60d169b9a99657ebada101f447378f227bffbc69d3d01003493c7d37500062cf28659c1e801010000000605000000000005f5e10002000000000000000001000000000000000003000104fff8";
    address constant VERIFY_TEST_SIGNER =
        0xb8d50f0bAE75BF6E03c104903d7C3aFc4a6596Da;

    function setUp() public {
        owner = address(1);
        PythLazer pythLazerImpl = new PythLazer();
        TransparentUpgradeableProxy proxy = new TransparentUpgradeableProxy(
            address(pythLazerImpl),
            owner,
            abi.encodeWithSelector(PythLazer.initialize.selector, owner)
        );
        pythLazer = PythLazer(address(proxy));
    }

    function test_update_add_signer() public {
        assert(!pythLazer.isValidSigner(address(2)));
        vm.prank(owner);
        pythLazer.updateTrustedSigner(address(2), block.timestamp + 1000);
        assert(pythLazer.isValidSigner(address(2)));
        skip(2000);
        assert(!pythLazer.isValidSigner(address(2)));
    }

    function test_update_remove_signer() public {
        assert(!pythLazer.isValidSigner(address(2)));
        vm.prank(owner);
        pythLazer.updateTrustedSigner(address(2), block.timestamp + 1000);
        assert(pythLazer.isValidSigner(address(2)));

        vm.prank(owner);
        pythLazer.updateTrustedSigner(address(2), 0);
        assert(!pythLazer.isValidSigner(address(2)));
    }

    function test_get_trusted_signers_empty() public view {
        PythLazer.TrustedSignerInfo[] memory signers = pythLazer
            .getTrustedSigners();
        assertEq(signers.length, 0);
    }

    function test_get_trusted_signers_insertion_order() public {
        address signerA = address(10);
        address signerB = address(11);
        address signerC = address(12);
        uint256 expiryA = block.timestamp + 1000;
        uint256 expiryB = block.timestamp + 2000;
        uint256 expiryC = block.timestamp + 3000;

        vm.startPrank(owner);
        pythLazer.updateTrustedSigner(signerA, expiryA);
        pythLazer.updateTrustedSigner(signerB, expiryB);
        pythLazer.updateTrustedSigner(signerC, expiryC);
        vm.stopPrank();

        PythLazer.TrustedSignerInfo[] memory signers = pythLazer
            .getTrustedSigners();
        assertEq(signers.length, 3);
        assertEq(signers[0].pubkey, signerA);
        assertEq(signers[0].expiresAt, expiryA);
        assertEq(signers[1].pubkey, signerB);
        assertEq(signers[1].expiresAt, expiryB);
        assertEq(signers[2].pubkey, signerC);
        assertEq(signers[2].expiresAt, expiryC);
    }

    function test_get_trusted_signers_removal_and_reuse() public {
        address signerA = address(10);
        address signerB = address(11);
        address signerC = address(12);
        uint256 expiry = block.timestamp + 1000;

        vm.startPrank(owner);
        pythLazer.updateTrustedSigner(signerA, expiry);
        pythLazer.updateTrustedSigner(signerB, expiry);

        // Remove the first signer; its slot must be skipped.
        pythLazer.updateTrustedSigner(signerA, 0);
        vm.stopPrank();

        PythLazer.TrustedSignerInfo[] memory signers = pythLazer
            .getTrustedSigners();
        assertEq(signers.length, 1);
        assertEq(signers[0].pubkey, signerB);

        // Adding a new signer reuses the freed slot 0, which comes before
        // signerB in slot order.
        vm.prank(owner);
        pythLazer.updateTrustedSigner(signerC, expiry);

        signers = pythLazer.getTrustedSigners();
        assertEq(signers.length, 2);
        assertEq(signers[0].pubkey, signerC);
        assertEq(signers[1].pubkey, signerB);
    }

    function test_get_trusted_signer_expiry() public {
        address signer = address(10);
        uint256 expiry = block.timestamp + 1234;

        assertEq(pythLazer.getTrustedSignerExpiry(address(99)), 0);

        vm.prank(owner);
        pythLazer.updateTrustedSigner(signer, expiry);
        assertEq(pythLazer.getTrustedSignerExpiry(signer), expiry);

        vm.prank(owner);
        pythLazer.updateTrustedSigner(signer, 0);
        assertEq(pythLazer.getTrustedSignerExpiry(signer), 0);
    }

    function test_version() public view {
        assertEq(pythLazer.version(), "0.3.0");
    }

    function test_set_verification_fee_by_owner() public {
        assertEq(pythLazer.verification_fee(), 1 wei);

        vm.expectEmit(address(pythLazer));
        emit PythLazer.VerificationFeeSet(1 wei, 100 wei);
        vm.prank(owner);
        pythLazer.setVerificationFee(100 wei);
        assertEq(pythLazer.verification_fee(), 100 wei);

        vm.expectEmit(address(pythLazer));
        emit PythLazer.VerificationFeeSet(100 wei, 0);
        vm.prank(owner);
        pythLazer.setVerificationFee(0);
        assertEq(pythLazer.verification_fee(), 0);
    }

    function test_set_verification_fee_by_non_owner_reverts() public {
        address intruder = address(42);
        vm.prank(intruder);
        vm.expectRevert(
            abi.encodeWithSelector(
                OwnableUpgradeable.OwnableUnauthorizedAccount.selector,
                intruder
            )
        );
        pythLazer.setVerificationFee(100 wei);

        assertEq(pythLazer.verification_fee(), 1 wei);
    }

    function test_verify_with_raised_fee() public {
        _addVerifyTestSigner();

        vm.prank(owner);
        pythLazer.setVerificationFee(100 wei);

        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);

        // Below the new fee.
        vm.prank(alice);
        vm.expectRevert("Insufficient fee provided");
        pythLazer.verifyUpdate{value: 99 wei}(VERIFY_TEST_UPDATE);
        assertEq(alice.balance, 1 ether);

        // Exactly the new fee.
        vm.prank(alice);
        pythLazer.verifyUpdate{value: 100 wei}(VERIFY_TEST_UPDATE);
        assertEq(alice.balance, 1 ether - 100 wei);

        // Above the new fee: the excess is refunded.
        vm.prank(alice);
        pythLazer.verifyUpdate{value: 0.5 ether}(VERIFY_TEST_UPDATE);
        assertEq(alice.balance, 1 ether - 200 wei);
    }

    function test_verify_with_zero_fee() public {
        _addVerifyTestSigner();

        vm.prank(owner);
        pythLazer.setVerificationFee(0);

        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);

        // No value attached succeeds and no refund transfer is attempted.
        vm.prank(alice);
        pythLazer.verifyUpdate(VERIFY_TEST_UPDATE);
        assertEq(alice.balance, 1 ether);
        assertEq(address(pythLazer).balance, 0);

        // Any value attached is refunded in full.
        vm.prank(alice);
        pythLazer.verifyUpdate{value: 1 wei}(VERIFY_TEST_UPDATE);
        assertEq(alice.balance, 1 ether);
        assertEq(address(pythLazer).balance, 0);
    }

    function test_verify_from_non_payable_caller_across_fee_change() public {
        _addVerifyTestSigner();
        NonPayableConsumer consumer = new NonPayableConsumer(pythLazer);
        vm.deal(address(consumer), 1 ether);

        // At the default fee the caller sends exactly the fee, so there is
        // nothing to refund and the call succeeds.
        consumer.verify(VERIFY_TEST_UPDATE, 1 wei);
        assertEq(address(consumer).balance, 1 ether - 1 wei);
        assertEq(address(pythLazer).balance, 1 wei);

        vm.prank(owner);
        pythLazer.setVerificationFee(0);

        // The same call still verifies. The caller cannot accept the refund,
        // so the 1 wei stays in PythLazer instead of reverting the call.
        vm.expectEmit(address(pythLazer));
        emit PythLazer.RefundFailed(address(consumer), 1 wei);
        consumer.verify(VERIFY_TEST_UPDATE, 1 wei);
        assertEq(address(consumer).balance, 1 ether - 2 wei);
        assertEq(address(pythLazer).balance, 2 wei);
    }

    function test_verify_from_gas_burning_receiver() public {
        _addVerifyTestSigner();
        vm.prank(owner);
        pythLazer.setVerificationFee(0);
        GasBurningConsumer consumer = new GasBurningConsumer(pythLazer);
        vm.deal(address(consumer), 1 ether);

        // The refund gets only the 2300-gas stipend, so a receive function
        // that burns all its gas cannot make verification run out of gas.
        consumer.verify{gas: 100_000}(VERIFY_TEST_UPDATE, 1 wei);
        assertEq(address(consumer).balance, 1 ether - 1 wei);
        assertEq(address(pythLazer).balance, 1 wei);
    }

    function test_verify_from_storage_writing_receiver() public {
        _addVerifyTestSigner();
        vm.prank(owner);
        pythLazer.setVerificationFee(0);
        StorageWritingConsumer consumer = new StorageWritingConsumer(pythLazer);
        vm.deal(address(consumer), 1 ether);

        // A storage write costs more than the 2300-gas stipend, so the receive
        // function cannot take the refund. Verification still succeeds and the
        // excess stays in PythLazer.
        vm.expectEmit(address(pythLazer));
        emit PythLazer.RefundFailed(address(consumer), 1 wei);
        consumer.verify(VERIFY_TEST_UPDATE, 1 wei);
        assertEq(consumer.received(), 0);
        assertEq(address(consumer).balance, 1 ether - 1 wei);
        assertEq(address(pythLazer).balance, 1 wei);
    }

    function test_withdraw_fees() public {
        _addVerifyTestSigner();
        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        pythLazer.verifyUpdate{value: 1 wei}(VERIFY_TEST_UPDATE);

        address payable sink = payable(makeAddr("sink"));
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                OwnableUpgradeable.OwnableUnauthorizedAccount.selector,
                alice
            )
        );
        pythLazer.withdrawFees(sink);

        vm.prank(owner);
        vm.expectRevert("Invalid recipient");
        pythLazer.withdrawFees(payable(address(0)));
        assertEq(address(pythLazer).balance, 1 wei);

        vm.expectEmit(address(pythLazer));
        emit PythLazer.FeesWithdrawn(sink, 1 wei);
        vm.prank(owner);
        pythLazer.withdrawFees(sink);
        assertEq(sink.balance, 1 wei);
        assertEq(address(pythLazer).balance, 0);
    }

    function test_verify() public {
        _addVerifyTestSigner();
        bytes memory update = VERIFY_TEST_UPDATE;

        uint256 fee = pythLazer.verification_fee();

        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);
        address bob = makeAddr("bob");
        vm.deal(bob, 1 ether);

        // Alice provides appropriate fee
        vm.prank(alice);
        pythLazer.verifyUpdate{value: fee}(update);
        assertEq(alice.balance, 1 ether - fee);

        // Alice overpays and is refunded
        vm.prank(alice);
        pythLazer.verifyUpdate{value: 0.5 ether}(update);
        assertEq(alice.balance, 1 ether - fee - fee);

        // Bob does not attach a fee
        vm.prank(bob);
        vm.expectRevert("Insufficient fee provided");
        pythLazer.verifyUpdate(update);
        assertEq(bob.balance, 1 ether);
    }

    // Helper Methods
    function _addVerifyTestSigner() internal {
        vm.prank(owner);
        pythLazer.updateTrustedSigner(VERIFY_TEST_SIGNER, 3000000000000000);
    }

    function buildPayload(
        uint64 timestamp,
        PythLazerStructs.Channel channel,
        bytes[] memory feedsData
    ) internal pure returns (bytes memory) {
        bytes memory payload = abi.encodePacked(
            uint32(2479346549), // PAYLOAD_FORMAT_MAGIC
            timestamp,
            uint8(channel),
            uint8(feedsData.length)
        );

        for (uint256 i = 0; i < feedsData.length; i++) {
            payload = bytes.concat(payload, feedsData[i]);
        }

        return payload;
    }

    function buildFeedData(
        uint32 feedId,
        bytes[] memory properties
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                feedId,
                uint8(properties.length),
                bytes.concat(
                    properties[0],
                    properties.length > 1 ? properties[1] : bytes("")
                )
            );
    }

    function concatProperties(
        bytes[] memory properties
    ) internal pure returns (bytes memory) {
        bytes memory result = "";
        for (uint256 i = 0; i < properties.length; i++) {
            result = bytes.concat(result, properties[i]);
        }
        return result;
    }

    function buildFeedDataMulti(
        uint32 feedId,
        bytes[] memory properties
    ) internal pure returns (bytes memory) {
        bytes memory propertiesBytes = concatProperties(properties);
        return
            abi.encodePacked(feedId, uint8(properties.length), propertiesBytes);
    }

    /// @notice Build a property with given ID and encoded value bytes
    /// @param propertyId The property ID (0-9)
    /// @param valueBytes The encoded value (int64/uint64 = 8 bytes, uint16/int16 = 2 bytes)
    function buildProperty(
        uint8 propertyId,
        bytes memory valueBytes
    ) internal pure returns (bytes memory) {
        // Funding properties (6, 7, 8) need a bool flag before the value
        if (
            (propertyId >= 6 && propertyId <= 8) ||
            propertyId == 12 ||
            propertyId == 13
        ) {
            return abi.encodePacked(propertyId, uint8(1), valueBytes);
        } else {
            // MarketSession (9) and other properties don't need the exists flag
            return abi.encodePacked(propertyId, valueBytes);
        }
    }

    /// @notice Build a funding property with None value (just the bool flag = 0)
    /// @param propertyId The property ID (must be 6, 7, or 8)
    function buildPropertyNone(
        uint8 propertyId
    ) internal pure returns (bytes memory) {
        require(
            (propertyId >= 6 && propertyId <= 8) || propertyId == 13,
            "Only for properties with an exists flag"
        );
        return abi.encodePacked(propertyId, uint8(0));
    }

    function encodeInt64(int64 value) internal pure returns (bytes memory) {
        return abi.encodePacked(value);
    }

    function encodeUint64(uint64 value) internal pure returns (bytes memory) {
        return abi.encodePacked(value);
    }

    function encodeInt16(int16 value) internal pure returns (bytes memory) {
        return abi.encodePacked(value);
    }

    function encodeUint16(uint16 value) internal pure returns (bytes memory) {
        return abi.encodePacked(value);
    }

    /// @notice Test parsing single feed with all 10 properties
    function test_parseUpdate_singleFeed_allProperties() public view {
        bytes[] memory properties = new bytes[](13);
        properties[0] = buildProperty(0, encodeInt64(100000000)); // price
        properties[1] = buildProperty(1, encodeInt64(99000000)); // bestBid
        properties[2] = buildProperty(2, encodeInt64(101000000)); // bestAsk
        properties[3] = buildProperty(3, encodeUint16(5)); // publisherCount
        properties[4] = buildProperty(4, encodeInt16(-8)); // exponent
        properties[5] = buildProperty(5, encodeInt64(50000)); // confidence
        properties[6] = buildProperty(6, encodeInt64(123456)); // fundingRate
        properties[7] = buildProperty(7, encodeUint64(1234567890)); // fundingTimestamp
        properties[8] = buildProperty(8, encodeUint64(3600)); // fundingRateInterval
        properties[9] = buildProperty(9, encodeInt16(0)); // marketSession (0 = REGULAR)
        properties[10] = buildProperty(10, encodeInt64(110000000)); // EMA price
        properties[11] = buildProperty(11, encodeInt64(55000)); // EMA confidence
        properties[12] = buildProperty(12, encodeUint64(1234500000)); // feedUpdateTimestamp

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(1, properties); // feedId = 1

        bytes memory payload = buildPayload(
            1700000000, // random timestamp
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        // Verify update header
        assertEq(update.timestamp, 1700000000);
        assertEq(
            uint8(update.channel),
            uint8(PythLazerStructs.Channel.RealTime)
        );
        assertEq(update.feeds.length, 1);

        // Verify feed data
        PythLazerStructs.Feed memory feed = update.feeds[0];
        assertEq(feed.feedId, 1);
        assertEq(PythLazerLib.getFeedId(feed), 1);
        assertEq(feed._price, 100000000);
        assertEq(feed._bestBidPrice, 99000000);
        assertEq(feed._bestAskPrice, 101000000);
        assertEq(feed._publisherCount, 5);
        assertEq(feed._exponent, -8);
        assertEq(feed._confidence, 50000);
        assertEq(feed._fundingRate, 123456);
        assertEq(feed._fundingTimestamp, 1234567890);
        assertEq(feed._fundingRateInterval, 3600);
        assertEq(
            uint8(feed._marketSession),
            uint8(PythLazerStructs.MarketSession.Regular)
        );
        assertEq(feed._emaPrice, 110000000);
        assertEq(feed._emaConfidence, 55000);
        assertEq(feed._feedUpdateTimestamp, 1234500000);

        // Verify exists flags (all should be set)
        assertTrue(PythLazerLib.hasPrice(feed));
        assertTrue(PythLazerLib.hasBestBidPrice(feed));
        assertTrue(PythLazerLib.hasBestAskPrice(feed));
        assertTrue(PythLazerLib.hasPublisherCount(feed));
        assertTrue(PythLazerLib.hasExponent(feed));
        assertTrue(PythLazerLib.hasConfidence(feed));
        assertTrue(PythLazerLib.hasFundingRate(feed));
        assertTrue(PythLazerLib.hasFundingTimestamp(feed));
        assertTrue(PythLazerLib.hasFundingRateInterval(feed));
        assertTrue(PythLazerLib.hasMarketSession(feed));
        assertTrue(PythLazerLib.hasEmaPrice(feed));
        assertTrue(PythLazerLib.hasEmaConfidence(feed));
        assertTrue(PythLazerLib.hasFeedUpdateTimestamp(feed));
    }

    /// @notice Test parsing single feed with minimal properties
    function test_parseUpdate_singleFeed_minimalProperties() public {
        bytes[] memory properties = new bytes[](2);
        properties[0] = buildProperty(0, encodeInt64(50000000));
        properties[1] = buildProperty(4, encodeInt16(-6));

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(10, properties);

        bytes memory payload = buildPayload(
            1600000000,
            PythLazerStructs.Channel.FixedRate50,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        assertEq(update.feeds.length, 1);
        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertEq(feed.feedId, 10);
        assertEq(PythLazerLib.getFeedId(feed), 10);
        assertEq(feed._price, 50000000);
        assertEq(feed._exponent, -6);

        // Only price and exponent should exist
        assertTrue(PythLazerLib.hasPrice(feed));
        assertTrue(PythLazerLib.hasExponent(feed));
        assertFalse(PythLazerLib.hasBestBidPrice(feed));
        assertFalse(PythLazerLib.hasConfidence(feed));

        // Requested checks (tri-state applicability)
        assertTrue(PythLazerLib.isPriceRequested(feed));
        assertTrue(PythLazerLib.isExponentRequested(feed));
        assertFalse(PythLazerLib.isBestBidPriceRequested(feed));
        assertFalse(PythLazerLib.isBestAskPriceRequested(feed));
        assertFalse(PythLazerLib.isPublisherCountRequested(feed));
        assertFalse(PythLazerLib.isConfidenceRequested(feed));
        assertFalse(PythLazerLib.isFundingRateRequested(feed));
        assertFalse(PythLazerLib.isFundingTimestampRequested(feed));
        assertFalse(PythLazerLib.isFundingRateIntervalRequested(feed));
        assertFalse(PythLazerLib.isMarketSessionRequested(feed));
        assertFalse(PythLazerLib.isEmaPriceRequested(feed));
        assertFalse(PythLazerLib.isEmaConfidenceRequested(feed));
        assertFalse(PythLazerLib.isFeedUpdateTimestampRequested(feed));
    }

    /// @notice Test parsing multiple feeds
    function test_parseUpdate_multipleFeeds() public {
        // Feed 1
        bytes[] memory props1 = new bytes[](5);
        props1[0] = buildProperty(0, encodeInt64(50000000000));
        props1[1] = buildProperty(3, encodeUint16(10));
        props1[2] = buildProperty(4, encodeInt16(-8));
        props1[3] = buildProperty(5, encodeInt64(10000000));
        props1[4] = buildProperty(1, encodeInt64(49900000000));

        // Feed 2
        bytes[] memory props2 = new bytes[](2);
        props2[0] = buildProperty(0, encodeInt64(3000000000));
        props2[1] = buildProperty(4, encodeInt16(-8));

        // Feed 3
        bytes[] memory props3 = new bytes[](3);
        props3[0] = buildProperty(0, encodeInt64(100000000));
        props3[1] = buildProperty(4, encodeInt16(-8));
        props3[2] = buildProperty(3, encodeUint16(7));

        bytes[] memory feeds = new bytes[](3);
        feeds[0] = buildFeedDataMulti(1, props1); // Feed 1
        feeds[1] = buildFeedDataMulti(2, props2); // Feed 2
        feeds[2] = buildFeedDataMulti(3, props3); // Feed 3

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        assertEq(update.feeds.length, 3);

        // Verify Feed 1
        assertEq(update.feeds[0].feedId, 1);
        assertEq(PythLazerLib.getFeedId(update.feeds[0]), 1);
        assertEq(update.feeds[0]._price, 50000000000);
        assertTrue(PythLazerLib.hasConfidence(update.feeds[0]));
        // Requested checks for Feed 1 (props: price, publisherCount, exponent, confidence, bestBid)
        assertTrue(PythLazerLib.isPriceRequested(update.feeds[0]));
        assertTrue(PythLazerLib.isPublisherCountRequested(update.feeds[0]));
        assertTrue(PythLazerLib.isExponentRequested(update.feeds[0]));
        assertTrue(PythLazerLib.isConfidenceRequested(update.feeds[0]));
        assertTrue(PythLazerLib.isBestBidPriceRequested(update.feeds[0]));
        assertFalse(PythLazerLib.isBestAskPriceRequested(update.feeds[0]));
        assertFalse(PythLazerLib.isFundingRateRequested(update.feeds[0]));
        assertFalse(PythLazerLib.isFundingTimestampRequested(update.feeds[0]));
        assertFalse(
            PythLazerLib.isFundingRateIntervalRequested(update.feeds[0])
        );
        assertFalse(PythLazerLib.isMarketSessionRequested(update.feeds[0]));
        assertFalse(PythLazerLib.isEmaPriceRequested(update.feeds[0]));
        assertFalse(PythLazerLib.isEmaConfidenceRequested(update.feeds[0]));
        assertFalse(
            PythLazerLib.isFeedUpdateTimestampRequested(update.feeds[0])
        );

        // Verify Feed 2
        assertEq(update.feeds[1].feedId, 2);
        assertEq(PythLazerLib.getFeedId(update.feeds[1]), 2);
        assertEq(update.feeds[1]._price, 3000000000);
        assertFalse(PythLazerLib.hasConfidence(update.feeds[1]));
        // Requested checks for Feed 2 (props: price, exponent)
        assertTrue(PythLazerLib.isPriceRequested(update.feeds[1]));
        assertTrue(PythLazerLib.isExponentRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isBestBidPriceRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isBestAskPriceRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isPublisherCountRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isConfidenceRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isFundingRateRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isFundingTimestampRequested(update.feeds[1]));
        assertFalse(
            PythLazerLib.isFundingRateIntervalRequested(update.feeds[1])
        );
        assertFalse(PythLazerLib.isMarketSessionRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isEmaPriceRequested(update.feeds[1]));
        assertFalse(PythLazerLib.isEmaConfidenceRequested(update.feeds[1]));
        assertFalse(
            PythLazerLib.isFeedUpdateTimestampRequested(update.feeds[1])
        );

        // Verify Feed 3
        assertEq(update.feeds[2].feedId, 3);
        assertEq(PythLazerLib.getFeedId(update.feeds[2]), 3);
        assertEq(update.feeds[2]._price, 100000000);
        assertEq(update.feeds[2]._publisherCount, 7);
        // Requested checks for Feed 3 (props: price, exponent, publisherCount)
        assertTrue(PythLazerLib.isPriceRequested(update.feeds[2]));
        assertTrue(PythLazerLib.isExponentRequested(update.feeds[2]));
        assertTrue(PythLazerLib.isPublisherCountRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isBestBidPriceRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isBestAskPriceRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isConfidenceRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isFundingRateRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isFundingTimestampRequested(update.feeds[2]));
        assertFalse(
            PythLazerLib.isFundingRateIntervalRequested(update.feeds[2])
        );
        assertFalse(PythLazerLib.isMarketSessionRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isEmaPriceRequested(update.feeds[2]));
        assertFalse(PythLazerLib.isEmaConfidenceRequested(update.feeds[2]));
        assertFalse(
            PythLazerLib.isFeedUpdateTimestampRequested(update.feeds[2])
        );
    }

    /// @notice Test parsing MarketSession property
    function test_parseUpdate_marketSession() public {
        bytes[] memory properties = new bytes[](3);
        properties[0] = buildProperty(0, encodeInt64(100000000)); // price
        properties[1] = buildProperty(4, encodeInt16(-8)); // exponent
        properties[2] = buildProperty(9, encodeInt16(1)); // marketSession (1 = PRE_MARKET)

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(1, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertEq(
            uint8(feed._marketSession),
            uint8(PythLazerStructs.MarketSession.PreMarket)
        );
        assertTrue(PythLazerLib.hasMarketSession(feed));
        assertTrue(PythLazerLib.isMarketSessionRequested(feed));
        assertEq(
            uint8(PythLazerLib.getMarketSession(feed)),
            uint8(PythLazerStructs.MarketSession.PreMarket)
        );

        // Test different market session values
        bytes[] memory properties2 = new bytes[](3);
        properties2[0] = buildProperty(0, encodeInt64(200000000));
        properties2[1] = buildProperty(4, encodeInt16(-8));
        properties2[2] = buildProperty(9, encodeInt16(2)); // POST_MARKET

        bytes[] memory feeds2 = new bytes[](1);
        feeds2[0] = buildFeedDataMulti(2, properties2);

        bytes memory payload2 = buildPayload(
            1700000001,
            PythLazerStructs.Channel.RealTime,
            feeds2
        );

        PythLazerStructs.Update memory update2 = PythLazerLib
            .parseUpdateFromPayload(payload2);

        PythLazerStructs.Feed memory feed2 = update2.feeds[0];
        assertEq(
            uint8(feed2._marketSession),
            uint8(PythLazerStructs.MarketSession.PostMarket)
        );
        assertEq(
            uint8(PythLazerLib.getMarketSession(feed2)),
            uint8(PythLazerStructs.MarketSession.PostMarket)
        );
    }

    /// @notice Test parsing UpdateMarketSession property
    function test_parseUpdate_updateMarketSession() public {
        bytes[] memory properties = new bytes[](2);
        properties[0] = buildProperty(9, encodeInt16(4)); // marketSession (4 = CLOSED)
        properties[1] = buildProperty(13, encodeInt16(0)); // updateMarketSession (0 = REGULAR)

        bytes[] memory feeds = new bytes[](2);
        feeds[0] = buildFeedDataMulti(1, properties);

        bytes[] memory properties2 = new bytes[](1);
        properties2[0] = buildPropertyNone(13);
        feeds[1] = buildFeedDataMulti(2, properties2);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];
        assertEq(
            uint8(PythLazerLib.getMarketSession(feed)),
            uint8(PythLazerStructs.MarketSession.Closed)
        );
        assertTrue(PythLazerLib.isUpdateMarketSessionRequested(feed));
        assertTrue(PythLazerLib.hasUpdateMarketSession(feed));
        assertEq(
            uint8(PythLazerLib.getUpdateMarketSession(feed)),
            uint8(PythLazerStructs.MarketSession.Regular)
        );

        PythLazerStructs.Feed memory feed2 = update.feeds[1];
        assertTrue(PythLazerLib.isUpdateMarketSessionRequested(feed2));
        assertFalse(PythLazerLib.hasUpdateMarketSession(feed2));
    }

    /// @notice Test parsing UpdateMarketSession from a payload served by the router
    function test_parseUpdate_updateMarketSession_realPayload() public {
        // Feeds 1 and 922 with price, exponent, marketSession, updateMarketSession
        bytes
            memory payload = hex"93c7d375000661a5849f62800302000000010400000005747a9877dd04fff80900000d0100000000039a04000000000001d3401804fffb0900010d00";

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];
        assertEq(PythLazerLib.getFeedId(feed), 1);
        assertEq(
            uint8(PythLazerLib.getUpdateMarketSession(feed)),
            uint8(PythLazerStructs.MarketSession.Regular)
        );

        PythLazerStructs.Feed memory feed2 = update.feeds[1];
        assertEq(PythLazerLib.getFeedId(feed2), 922);
        assertEq(
            uint8(PythLazerLib.getMarketSession(feed2)),
            uint8(PythLazerStructs.MarketSession.PreMarket)
        );
        assertTrue(PythLazerLib.isUpdateMarketSessionRequested(feed2));
        assertFalse(PythLazerLib.hasUpdateMarketSession(feed2));
    }

    /// @notice Test MarketSession getter when not requested
    function test_parseUpdate_marketSessionNotRequested() public {
        bytes[] memory properties = new bytes[](2);
        properties[0] = buildProperty(0, encodeInt64(100000000));
        properties[1] = buildProperty(4, encodeInt16(-8));

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(1, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertFalse(PythLazerLib.isMarketSessionRequested(feed));
        assertFalse(PythLazerLib.hasMarketSession(feed));
    }

    /// @notice Test when optional properties are zero
    function test_parseUpdate_optionalMissing_priceZero() public {
        bytes[] memory properties = new bytes[](3);
        properties[0] = buildProperty(0, encodeInt64(0));
        properties[1] = buildProperty(4, encodeInt16(-8));
        properties[2] = buildProperty(3, encodeUint16(3));

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(5, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertEq(feed._price, 0);
        assertTrue(PythLazerLib.isPriceRequested(feed));
        assertFalse(PythLazerLib.hasPrice(feed));
        assertTrue(PythLazerLib.hasExponent(feed));
        assertTrue(PythLazerLib.hasPublisherCount(feed));
    }

    /// @notice Test confidence = 0
    function test_parseUpdate_optionalMissing_confidenceZero() public {
        bytes[] memory properties = new bytes[](3);
        properties[0] = buildProperty(0, encodeInt64(100000));
        properties[1] = buildProperty(4, encodeInt16(-6));
        properties[2] = buildProperty(5, encodeInt64(0));

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(7, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertTrue(PythLazerLib.hasPrice(feed));
        assertTrue(PythLazerLib.isConfidenceRequested(feed));
        assertFalse(PythLazerLib.hasConfidence(feed));
        assertEq(feed._confidence, 0);
    }

    /// @notice Test negative values for signed fields
    function test_parseUpdate_negativeValues() public {
        bytes[] memory properties = new bytes[](3);
        properties[0] = buildProperty(0, encodeInt64(-50000000)); // negative price
        properties[1] = buildProperty(4, encodeInt16(-12)); // negative exponent
        properties[2] = buildProperty(6, encodeInt64(-999)); // negative funding rate

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(20, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        PythLazerStructs.Update memory update = PythLazerLib
            .parseUpdateFromPayload(payload);

        PythLazerStructs.Feed memory feed = update.feeds[0];

        assertEq(feed._price, -50000000);
        assertEq(feed._exponent, -12);
        assertEq(feed._fundingRate, -999);

        // Negative values should still count as "exists"
        assertTrue(PythLazerLib.hasPrice(feed));
        assertTrue(PythLazerLib.hasFundingRate(feed));
    }

    function test_parseUpdate_extraBytes() public {
        bytes[] memory properties = new bytes[](1);
        properties[0] = buildProperty(0, encodeInt64(100));

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(1, properties);

        bytes memory validPayload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        // Add extra bytes at the end
        bytes memory payloadWithExtra = bytes.concat(
            validPayload,
            hex"deadbeef"
        );

        vm.expectRevert("Payload has extra unknown bytes");
        PythLazerLib.parseUpdateFromPayload(payloadWithExtra);
    }

    /// @notice Test unknown property ID
    function test_parseUpdate_unknownProperty() public {
        // Build payload with invalid property ID (14, which is > 13)
        bytes memory invalidProperty = buildProperty(14, encodeInt64(100));

        bytes[] memory properties = new bytes[](1);
        properties[0] = invalidProperty;

        bytes[] memory feeds = new bytes[](1);
        feeds[0] = buildFeedDataMulti(1, properties);

        bytes memory payload = buildPayload(
            1700000000,
            PythLazerStructs.Channel.RealTime,
            feeds
        );

        vm.expectRevert("Unknown property");
        PythLazerLib.parseUpdateFromPayload(payload);
    }
}

/// A consumer that pays the verification fee but cannot accept ETH: it
/// declares no payable receive or fallback function.
contract NonPayableConsumer {
    PythLazer immutable pythLazer;

    constructor(PythLazer _pythLazer) {
        pythLazer = _pythLazer;
    }

    function verify(bytes calldata update, uint256 value) external {
        pythLazer.verifyUpdate{value: value}(update);
    }
}

/// A consumer whose receive function burns all the gas it gets.
contract GasBurningConsumer is NonPayableConsumer {
    constructor(PythLazer _pythLazer) NonPayableConsumer(_pythLazer) {}

    receive() external payable {
        while (true) {}
    }
}

/// A consumer whose receive function writes to storage.
contract StorageWritingConsumer is NonPayableConsumer {
    uint256 public received;

    constructor(PythLazer _pythLazer) NonPayableConsumer(_pythLazer) {}

    receive() external payable {
        received += msg.value;
    }
}
