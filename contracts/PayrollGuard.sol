// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PayrollGuard
/// @notice Lets an agent pay ONLY what a manager approved: a named payee, a token, an exact amount, once.
///
/// How it fits with Altana:
/// - The manager's Altana wallet (the "owner") registers obligations with its ADMIN key.
/// - The agent's Altana session key is allowed to call exactly one function here: pay(bytes32).
///   Both admin and session calls arrive with msg.sender == the wallet, so the restriction that the
///   agent cannot create obligations is enforced by the session's call permissions
///   ({ to: PayrollGuard, signature: "pay(bytes32)" }), not by this contract.
/// - The wallet approves this contract once per token (admin action). pay() pulls from the wallet
///   straight to the payee, so tokens never sit in this contract.
///
/// Status: draft for the hackathon. Not audited.
contract PayrollGuard {
    struct Obligation {
        address owner;     // the manager's wallet
        address payee;
        address token;
        uint256 amount;
        bool paid;
        bool cancelled;
    }

    mapping(bytes32 => Obligation) public obligations;

    event ObligationCreated(bytes32 indexed id, address indexed owner, address indexed payee, address token, uint256 amount);
    event ObligationCancelled(bytes32 indexed id);
    event Paid(bytes32 indexed id, address indexed owner, address indexed payee, address token, uint256 amount);

    error AlreadyExists();
    error NotFound();
    error NotOwner();
    error AlreadySettled();
    error BadInput();
    error TransferFailed();

    /// @notice Admin-only by convention: the agent's session is never allowed to call this.
    function createObligation(bytes32 id, address payee, address token, uint256 amount) external {
        if (obligations[id].owner != address(0)) revert AlreadyExists();
        if (payee == address(0) || token == address(0) || amount == 0) revert BadInput();
        obligations[id] = Obligation(msg.sender, payee, token, amount, false, false);
        emit ObligationCreated(id, msg.sender, payee, token, amount);
    }

    function cancel(bytes32 id) external {
        Obligation storage ob = obligations[id];
        if (ob.owner == address(0)) revert NotFound();
        if (ob.owner != msg.sender) revert NotOwner();
        if (ob.paid || ob.cancelled) revert AlreadySettled();
        ob.cancelled = true;
        emit ObligationCancelled(id);
    }

    /// @notice Pays one obligation, exactly once, from the owner's wallet to the approved payee.
    function pay(bytes32 id) external {
        Obligation storage ob = obligations[id];
        if (ob.owner == address(0)) revert NotFound();
        if (ob.owner != msg.sender) revert NotOwner();
        if (ob.paid || ob.cancelled) revert AlreadySettled();
        ob.paid = true; // effects before interaction

        // Low-level call so tokens that don't return a bool (USD₮-style) still work.
        (bool ok, bytes memory ret) =
            ob.token.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", ob.owner, ob.payee, ob.amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();

        emit Paid(id, ob.owner, ob.payee, ob.token, ob.amount);
    }
}
