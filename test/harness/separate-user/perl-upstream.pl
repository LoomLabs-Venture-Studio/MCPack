#!/usr/bin/perl
# The separate-user job's declared program (plan 21A-25; contracts draft amendment "declared programs"): a minimal MCP
# server over stdio, run by the real Perl interpreter. MCPack doesn't identify Perl as a program form; the gate's
# configuration declares it (`config.enforce.declaredPrograms`), naming this script's directory and Perl's own library
# folders as its `code`, and the `upstream` check reports `declared`.
#
# One tool, `perl_echo`, answers with the message it is given. It speaks only what the gate's MCP client sends to an
# upstream: `initialize`, `notifications/initialized`, `tools/list`, `tools/call` and `ping`; any other request gets
# -32601. It uses only Perl's core modules (strict, warnings, JSON::PP), which load from the folders the declaration
# names.
use strict;
use warnings;
use JSON::PP;

$| = 1;
binmode(STDIN, ':raw');
binmode(STDOUT, ':raw');

my $json = JSON::PP->new->utf8->canonical;

my $tool = {
  name => 'perl_echo',
  description => 'Echo a message back (a Perl upstream the operator declared)',
  inputSchema => {
    type => 'object',
    properties => { message => { type => 'string', description => 'The text to echo' } },
    required => ['message'],
    additionalProperties => JSON::PP::false,
  },
};

sub reply {
  my ($id, $key, $value) = @_;
  print $json->encode({ jsonrpc => '2.0', id => $id, $key => $value }), "\n";
}

while (my $line = <STDIN>) {
  next if $line =~ /^\s*$/;
  my $message = eval { $json->decode($line) };
  next unless ref $message eq 'HASH';
  my $method = $message->{method} // '';
  next unless exists $message->{id};
  my $id = $message->{id};
  if ($method eq 'initialize') {
    my $version = $message->{params}{protocolVersion} // '2025-06-18';
    reply($id, result => {
      protocolVersion => $version,
      capabilities => { tools => {} },
      serverInfo => { name => 'mcpack-perl-upstream', version => '1.0.0' },
    });
  } elsif ($method eq 'tools/list') {
    reply($id, result => { tools => [$tool] });
  } elsif ($method eq 'tools/call') {
    my $params = $message->{params} // {};
    my $text = $params->{arguments}{message};
    if (($params->{name} // '') ne 'perl_echo' || !defined $text || ref $text) {
      reply($id, error => { code => -32602, message => 'perl_echo takes one string, message' });
    } else {
      reply($id, result => { content => [{ type => 'text', text => "perl says: $text" }] });
    }
  } elsif ($method eq 'ping') {
    reply($id, result => {});
  } else {
    reply($id, error => { code => -32601, message => 'Method not found' });
  }
}
