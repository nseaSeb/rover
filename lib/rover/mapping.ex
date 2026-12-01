defmodule Rover.Mapping do
  @moduledoc false
  # What `Rover.Marker`, `Rover.Shape`, `Rover.Heatmap` and `<.map>` share:
  # reading a field through the caller's mapping, checking that mapping, and
  # checking option lists against the names Rover knows.
  #
  # All three take a keyword list mapping a Rover field onto a key or an
  # accessor of the caller's own rows, and all three read it with
  # `Keyword.fetch/2` per field — so a field that was never mapped falls back to
  # its default keys, and a name Rover does not have is read by nobody. Left
  # unchecked that is a typo which renders a map as if nothing had been said,
  # and a mapping written backwards (a bare list of keys) which does the same.

  @doc """
  Raises unless `opts` is a keyword list naming only `fields`.

  `noun` names the thing being built and `example` shows a correct mapping; both
  go into the error, because the mistake is always in the caller's template.
  """
  @spec validate!(term(), [atom()], String.t(), String.t()) :: :ok
  def validate!(opts, fields, noun, example) when is_list(opts) do
    Enum.each(opts, fn
      {field, _accessor} when is_atom(field) ->
        field in fields ||
          raise ArgumentError, """
          unknown #{noun} field #{inspect(field)} in the field mapping.

          Expected any of: #{Enum.map_join(fields, ", ", &inspect/1)}.
          """

      other ->
        raise ArgumentError, """
        expected the #{noun} field mapping to be a keyword list, got #{inspect(other)} in #{inspect(opts)}.

        A mapping goes from a Rover field to your key or accessor:

            #{example}
        """
    end)
  end

  def validate!(other, _fields, noun, _example) do
    raise ArgumentError,
          "expected the #{noun} field mapping to be a keyword list, got: #{inspect(other)}"
  end

  @doc """
  Reads `field` from `source`: through its accessor when `opts` maps it, else
  from the first of its `defaults` keys holding something other than `nil`.
  """
  @spec extract(map(), atom(), keyword(), keyword(), String.t()) :: term()
  def extract(source, field, opts, defaults, subject \\ "field") do
    case Keyword.fetch(opts, field) do
      {:ok, accessor} -> read(source, accessor, subject)
      :error -> first_present(source, Keyword.fetch!(defaults, field))
    end
  end

  # Not Enum.find_value/2: that skips `false` too, and `draggable: false` is a
  # value, not an absence.
  defp first_present(source, keys) do
    Enum.reduce_while(keys, nil, fn key, nil ->
      case Map.get(source, key) do
        nil -> {:cont, nil}
        value -> {:halt, value}
      end
    end)
  end

  @doc """
  Reads one value through an accessor: a 1-arity function, or a key.

  `subject` names the accessor in the error raised for a function of any other
  arity.
  """
  @spec read(map(), term(), String.t()) :: term()
  def read(source, accessor, subject \\ "field")

  def read(source, fun, _subject) when is_function(fun, 1), do: fun.(source)

  # A function of any other arity can only be a mistake, and the mistake is easy to
  # make: `mix format` rewrites `&(&1.orders / 40)` as `& &1.orders/40`, which Elixir
  # parses as a capture of arity 40. Falling through to `Map.get(source, fun)` would
  # return nil and quietly substitute the default — a wrong map with no error.
  def read(_source, fun, subject) when is_function(fun) do
    raise ArgumentError, """
    #{subject} accessor must be a 1-arity function, got one of arity #{:erlang.fun_info(fun)[:arity]}.

    If you wrote a capture containing a division, wrap it or use fn:

        fn row -> row.orders / 40 end
    """
  end

  def read(source, key, _subject), do: Map.get(source, key)

  @doc """
  What to read a coordinate from, given the `:lat`/`:lon` accessors in `opts`.

  Mapping one axis must not stop the other being read from its usual key:
  `lat: :latitude` on a `%{latitude: _, lon: _}` should still find `:lon`.

  `:both` says what two mapped axes become: a `{lat, lon}` tuple, or merged over
  the source like one, so its own keys are still a fallback.
  """
  @spec coord_input(map(), keyword(), String.t() | nil, :tuple | :merge) :: term()
  def coord_input(source, opts, noun, both \\ :tuple) do
    overrides =
      for field <- [:lat, :lon],
          accessor = Keyword.get(opts, field),
          not is_nil(accessor),
          into: %{},
          do: {field, read(source, accessor, accessor_subject(noun, field))}

    case {map_size(overrides), both} do
      {0, _} -> source
      {2, :tuple} -> {overrides.lat, overrides.lon}
      _ -> source |> plain() |> Map.merge(overrides)
    end
  end

  defp accessor_subject(nil, _field), do: "field"
  defp accessor_subject(noun, field), do: "#{noun} #{inspect(field)}"

  defp plain(source) when is_struct(source), do: Map.from_struct(source)
  defp plain(source), do: source

  @doc """
  Raises unless every one of `keys` is in `known`. `what` names a key in the
  error, as in "unknown cluster option :distnace".
  """
  @spec known!([term()], [atom()], String.t()) :: :ok
  def known!(keys, known, what) do
    Enum.each(keys, fn key ->
      key in known ||
        raise ArgumentError, """
        unknown #{what} #{inspect(key)}.

        Expected any of: #{Enum.map_join(known, ", ", &inspect/1)}.
        """
    end)
  end

  @spec to_string_or_nil(term()) :: String.t() | nil
  def to_string_or_nil(nil), do: nil
  def to_string_or_nil(value) when is_binary(value), do: value
  def to_string_or_nil(value), do: to_string(value)

  @spec drop_nils(map()) :: map()
  def drop_nils(map), do: map |> Enum.reject(fn {_key, value} -> is_nil(value) end) |> Map.new()
end
